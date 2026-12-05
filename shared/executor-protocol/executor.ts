/**
 * The executor process itself (`executor.*`), defined once like `session.*`.
 */
import { z } from "zod";
import { protocolType } from "./registry";

/**
 * `executor.reexec`: the executor replaces its program in place (execve, same
 * pid) and hands its running sessions to the new program, which keeps them
 * going without interruption. Declared only by an executor serving its local
 * NarraFork over a Unix socket on Linux or macOS, with sessions recorded on disk.
 */
export const EXECUTOR_REEXEC_FEATURE = "executor.reexec.v1";

/**
 * `executor.drain`: the executor stops taking new sessions, keeps serving the
 * ones it holds, and exits once it holds none (each released, or expired after
 * it exited). How a Windows executor, which cannot exec in place, makes way for
 * a newer one without ending sessions: the successor takes the new work while
 * this one finishes its own.
 */
export const EXECUTOR_DRAIN_FEATURE = "executor.drain.v1";

export const EXECUTOR_FEATURES = {
	FeatureExecutorReexecV1: EXECUTOR_REEXEC_FEATURE,
	FeatureExecutorDrainV1: EXECUTOR_DRAIN_FEATURE,
} as const;

export const ExecutorReexecParams = protocolType(
	"ExecutorReexecParams",
	z
		.object({
			program: z.string().describe("Absolute path of the new executor program."),
			sha256: z.string().describe("Its SHA-256 in hex; the file must match it."),
		})
		.describe(
			"Replaces the executor's program in place. The reply comes before the exec; the connection then closes and the new program listens on the same socket.",
		),
);

export const ExecutorDrainResult = protocolType(
	"ExecutorDrainResult",
	z
		.object({
			sessions: z
				.array(z.string())
				.describe(
					"Ids of the sessions the executor still holds, running or exited and not yet released. It exits once this would be empty.",
				),
		})
		.describe(
			"The executor refuses new sessions from now on (session.open fails) and exits once it holds none. Idempotent.",
		),
);

/** Method → parameter / result types. Results without a type are `{}`. */
export const EXECUTOR_METHODS = {
	"executor.reexec": { goName: "MethodExecutorReexec", params: ExecutorReexecParams },
	"executor.drain": { goName: "MethodExecutorDrain", result: ExecutorDrainResult },
} as const;

export type ExecutorReexecParams = z.infer<typeof ExecutorReexecParams>;
export type ExecutorDrainResult = z.infer<typeof ExecutorDrainResult>;
