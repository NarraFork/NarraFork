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

/**
 * `executor.proxyEnv`: the local NarraFork hands its executor the proxy variables
 * its own subprocesses get, so Git push/fetch and other children of the executor
 * use the user's proxy even when the executor was started, or replaced in place,
 * by an older NarraFork without them. Declared only by an executor serving its
 * local NarraFork (Unix socket, or a loopback listener with a listen file).
 */
export const EXECUTOR_PROXY_ENV_FEATURE = "executor.proxy-env.v1";

/** The proxy variables `executor.proxyEnv` may set; any of them not given is unset. */
export const EXECUTOR_PROXY_ENV_KEYS = [
	"HTTP_PROXY",
	"http_proxy",
	"HTTPS_PROXY",
	"https_proxy",
	"ALL_PROXY",
	"all_proxy",
	"NO_PROXY",
	"no_proxy",
] as const;

export const EXECUTOR_FEATURES = {
	FeatureExecutorReexecV1: EXECUTOR_REEXEC_FEATURE,
	FeatureExecutorDrainV1: EXECUTOR_DRAIN_FEATURE,
	FeatureExecutorProxyEnvV1: EXECUTOR_PROXY_ENV_FEATURE,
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

export const ExecutorProxyEnvParams = protocolType(
	"ExecutorProxyEnvParams",
	z
		.object({
			vars: z
				.record(z.string(), z.string())
				.describe(
					"Proxy variables to set in the executor's environment (HTTP_PROXY, HTTPS_PROXY, ALL_PROXY, NO_PROXY, either case). Any of those not given, or given empty, is unset; other names are refused.",
				),
		})
		.describe(
			"Replaces the proxy variables the executor and the processes it starts from now on inherit. Idempotent.",
		),
);

/** Method → parameter / result types. Results without a type are `{}`. */
export const EXECUTOR_METHODS = {
	"executor.reexec": { goName: "MethodExecutorReexec", params: ExecutorReexecParams },
	"executor.drain": { goName: "MethodExecutorDrain", result: ExecutorDrainResult },
	"executor.proxyEnv": { goName: "MethodExecutorProxyEnv", params: ExecutorProxyEnvParams },
} as const;

export type ExecutorReexecParams = z.infer<typeof ExecutorReexecParams>;
export type ExecutorDrainResult = z.infer<typeof ExecutorDrainResult>;
export type ExecutorProxyEnvParams = z.infer<typeof ExecutorProxyEnvParams>;
