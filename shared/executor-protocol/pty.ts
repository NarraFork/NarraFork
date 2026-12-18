/**
 * Interactive terminals tied to one connection (`pty.*`), defined once for
 * NarraFork and the executor.
 *
 * pty.open is a long-lived RPC: its rpc_stream frames carry terminal output on the
 * "pty" channel until the shell exits, then the rpc_result reports the exit code.
 * pty.write, pty.resize and pty.kill are short RPCs naming the caller-chosen
 * ptyId, which the caller knows before pty.open resolves. Terminals that outlive a
 * connection use `session.*` instead.
 */
import { z } from "zod";
import { protocolType } from "./registry";

/** pty.open sends one empty "pty_ready" frame once the shell runs, before any output. */
export const FEATURE_PTY_READY_STREAM_V1 = "pty.ready-stream.v1";

export const PTY_FEATURES = { FeaturePtyReadyStreamV1: FEATURE_PTY_READY_STREAM_V1 } as const;

/** Stream channels of pty.open. */
export const PTY_CHANNELS = {
	ChannelPty: "pty",
	ChannelPtyReady: "pty_ready",
} as const;

const ptyId = z.string().describe("Caller-chosen id used by pty.write, pty.resize and pty.kill.");

export const PtyOpenParams = protocolType(
	"PtyOpenParams",
	z.object({
		ptyId,
		cmd: z.array(z.string()).describe("argv; empty means the login shell."),
		cwd: z.string(),
		cols: z.number().int(),
		rows: z.number().int(),
		env: z.record(z.string(), z.string()).optional(),
	}),
);

export const PtyOpenResult = protocolType(
	"PtyOpenResult",
	z.object({ exitCode: z.number().int().nullable().meta({ goType: "int" }) }),
);

export const PtyWriteParams = protocolType(
	"PtyWriteParams",
	z.object({
		ptyId,
		dataB64: z.string().describe("Base64-encoded bytes for the terminal's input."),
	}),
);

export const PtyResizeParams = protocolType(
	"PtyResizeParams",
	z.object({ ptyId, cols: z.number().int(), rows: z.number().int() }),
);

export const PtyKillParams = protocolType("PtyKillParams", z.object({ ptyId }));

export const PTY_METHODS = {
	"pty.open": { goName: "MethodPtyOpen", params: PtyOpenParams, result: PtyOpenResult },
	"pty.write": { goName: "MethodPtyWrite", params: PtyWriteParams },
	"pty.resize": { goName: "MethodPtyResize", params: PtyResizeParams },
	"pty.kill": { goName: "MethodPtyKill", params: PtyKillParams },
} as const;

export const PTY_TYPES = [
	PtyOpenParams,
	PtyOpenResult,
	PtyWriteParams,
	PtyResizeParams,
	PtyKillParams,
] as const;

export type PtyOpenParams = z.infer<typeof PtyOpenParams>;
export type PtyOpenResult = z.infer<typeof PtyOpenResult>;
export type PtyWriteParams = z.infer<typeof PtyWriteParams>;
export type PtyResizeParams = z.infer<typeof PtyResizeParams>;
export type PtyKillParams = z.infer<typeof PtyKillParams>;
