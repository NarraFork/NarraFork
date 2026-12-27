/**
 * The script process (`narrafork-executor code-mode`): one JavaScript program that
 * calls tools. NarraFork starts one process per script and talks to it over
 * stdin/stdout, one JSON frame per line; it is not part of a device connection.
 *
 * NarraFork sends one start frame, then a call-result frame for every call frame it
 * receives. The process sends call, output, image and store frames as the script makes
 * them, one done frame, and exits. Closing stdin ends it at once.
 */
import { z } from "zod";
import { protocolType } from "./registry";

/** The `type` of each frame. */
export const CODE_MODE_FRAME_TYPES = {
	FrameScriptStart: "start",
	FrameScriptCallResult: "call_result",
	FrameScriptCall: "call",
	FrameScriptOutput: "output",
	FrameScriptImage: "image",
	FrameScriptStore: "store",
	FrameScriptDone: "done",
} as const;

/** Why a script failed, when it is not an ordinary JavaScript error. */
export const CODE_MODE_ERROR_CODES = {
	/** The source does not parse. */
	ScriptErrorSyntax: "syntax",
	/** The script threw, or awaited a call that failed, and did not catch it. */
	ScriptErrorThrown: "thrown",
	/** It used up its running time; waiting for tools does not count. */
	ScriptErrorTime: "time",
	/** It used up its memory. */
	ScriptErrorMemory: "memory",
	/** It awaits something that nothing will ever settle. */
	ScriptErrorStalled: "stalled",
} as const;

const T = CODE_MODE_FRAME_TYPES;
const E = CODE_MODE_ERROR_CODES;
/** Any JSON value, passed through without decoding it. */
const json = () => z.unknown().meta({ goType: "json.RawMessage" });
const int = () => z.number().int();

export const ScriptLimits = protocolType(
	"ScriptLimits",
	z.object({
		runMs: int().describe("Time spent running JavaScript. Waiting for calls does not count."),
		memoryBytes: int().describe("The JavaScript heap."),
		maxCalls: int().describe("Tool calls over the whole script."),
		callBytes: int().describe("The JSON input of one call."),
		outputBytes: int().describe("All output text together."),
		storeBytes: int().describe("All stored values together, those from earlier scripts included."),
	}),
);

export const ScriptStartFrame = protocolType(
	"ScriptStartFrame",
	z
		.object({
			type: z.literal(T.FrameScriptStart),
			source: z.string().describe("The body of an async function."),
			tools: z.array(z.string()).describe("Names callable as tools.<name>(input)."),
			store: z
				.record(z.string(), json())
				.meta({ goType: "map[string]json.RawMessage" })
				.describe("What load() finds: the values earlier scripts stored."),
			limits: ScriptLimits,
		})
		.describe("Runs a script. Always the first frame, and sent once."),
);

export const ScriptCallResultFrame = protocolType(
	"ScriptCallResultFrame",
	z
		.object({
			type: z.literal(T.FrameScriptCallResult),
			id: int(),
			ok: z.boolean(),
			value: json().optional().describe("What the call returns to the script, when ok."),
			error: z.string().optional().describe("The message the call throws, when not ok."),
		})
		.describe("Settles a call."),
);

export const ScriptCallFrame = protocolType(
	"ScriptCallFrame",
	z
		.object({ type: z.literal(T.FrameScriptCall), id: int(), tool: z.string(), input: json() })
		.describe("The script calls a tool. Several calls can be open at once."),
);

export const ScriptOutputFrame = protocolType(
	"ScriptOutputFrame",
	z
		.object({ type: z.literal(T.FrameScriptOutput), text: z.string() })
		.describe("The script printed something for the model."),
);

export const ScriptImageFrame = protocolType(
	"ScriptImageFrame",
	z
		.object({ type: z.literal(T.FrameScriptImage), id: z.string() })
		.describe("The script shows the model an image a call returned, by the id NarraFork gave it."),
);

export const ScriptStoreFrame = protocolType(
	"ScriptStoreFrame",
	z
		.object({ type: z.literal(T.FrameScriptStore), key: z.string(), value: json() })
		.describe("The script stored a value for later scripts."),
);

export const ScriptError = protocolType(
	"ScriptError",
	z.object({
		code: z.enum([
			E.ScriptErrorSyntax,
			E.ScriptErrorThrown,
			E.ScriptErrorTime,
			E.ScriptErrorMemory,
			E.ScriptErrorStalled,
		]),
		message: z.string(),
		line: int().optional().describe("1-based line in the source, when known."),
		column: int().optional(),
		stack: z.string().optional(),
	}),
);

export const ScriptDoneFrame = protocolType(
	"ScriptDoneFrame",
	z
		.object({
			type: z.literal(T.FrameScriptDone),
			error: ScriptError.optional().describe("Absent when the script finished."),
			openCalls: int().describe("Calls it did not wait for."),
		})
		.describe("The script ended. Always the last frame."),
);

export const CODE_MODE_TYPES = [
	ScriptLimits,
	ScriptStartFrame,
	ScriptCallResultFrame,
	ScriptCallFrame,
	ScriptOutputFrame,
	ScriptImageFrame,
	ScriptStoreFrame,
	ScriptError,
	ScriptDoneFrame,
] as const;

export type ScriptLimits = z.infer<typeof ScriptLimits>;
export type ScriptStartFrame = z.infer<typeof ScriptStartFrame>;
export type ScriptCallResultFrame = z.infer<typeof ScriptCallResultFrame>;
export type ScriptCallFrame = z.infer<typeof ScriptCallFrame>;
export type ScriptOutputFrame = z.infer<typeof ScriptOutputFrame>;
export type ScriptImageFrame = z.infer<typeof ScriptImageFrame>;
export type ScriptStoreFrame = z.infer<typeof ScriptStoreFrame>;
export type ScriptError = z.infer<typeof ScriptError>;
export type ScriptDoneFrame = z.infer<typeof ScriptDoneFrame>;
export type ScriptFrame =
	ScriptCallFrame | ScriptOutputFrame | ScriptImageFrame | ScriptStoreFrame | ScriptDoneFrame;
