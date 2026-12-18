/**
 * One-shot commands (`exec.start`) and the liveness check (`system.ping`),
 * defined once for NarraFork and the executor.
 *
 * exec.start streams output as rpc_stream frames on the stdout and stderr
 * channels, then answers with {@link ExecStartResult}. Commands that must outlive
 * a connection use `session.open { kind: "exec" }` instead.
 */
import { z } from "zod";
import { protocolType } from "./registry";

/** Stream channels of exec.start. */
export const EXEC_CHANNELS = {
	ChannelStdout: "stdout",
	ChannelStderr: "stderr",
} as const;

export const ExecStartParams = protocolType(
	"ExecStartParams",
	z.object({
		command: z.string().describe("Run with the executor's shell."),
		cwd: z.string(),
		freshEnv: z
			.boolean()
			.optional()
			.describe("A minimal environment instead of the executor's own, with env on top."),
		env: z.record(z.string(), z.string()).optional(),
		timeoutMs: z.number().int().describe("Hard timeout enforced by the executor."),
		maxBytes: z.number().int().describe("Most output bytes streamed before the rest is cut off."),
	}),
);

export const ExecStartResult = protocolType(
	"ExecStartResult",
	z
		.object({
			exitCode: z.number().int().nullable().meta({ goType: "int" }),
			timedOut: z.boolean(),
			truncated: z.boolean(),
		})
		.describe("How the command ended; its output came as stream frames before this."),
);

export const SystemPingResult = protocolType("SystemPingResult", z.object({ ok: z.literal(true) }));

export const EXEC_METHODS = {
	"system.ping": { goName: "MethodSystemPing", result: SystemPingResult },
	"exec.start": { goName: "MethodExecStart", params: ExecStartParams, result: ExecStartResult },
} as const;

export const EXEC_TYPES = [SystemPingResult, ExecStartParams, ExecStartResult] as const;

export type ExecStartParams = z.infer<typeof ExecStartParams>;
export type ExecStartResult = z.infer<typeof ExecStartResult>;
export type SystemPingResult = z.infer<typeof SystemPingResult>;
