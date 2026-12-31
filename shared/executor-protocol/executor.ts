/**
 * The executor process itself (`executor.*`), defined once like `session.*`.
 */
import { z } from "zod";
import { protocolType } from "./registry";
import { EXECUTOR_UPGRADE_FEATURE } from "./upgrade-feature";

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

/**
 * `executor.upgradeBegin` / `upgradeChunk` / `upgradeCommit`: NarraFork sends an
 * executor on another machine its next program over the connection they already
 * have, and the executor switches to it itself, keeping its sessions as a re-run
 * installer would. Declared by every device executor that knows the methods,
 * including one that cannot switch as it is installed: `upgradeBegin` says why.
 */
export { EXECUTOR_UPGRADE_FEATURE };

/**
 * Why a device cannot switch programs by itself; its owner re-runs the install
 * command instead.
 *
 * - `shell_disabled`: the operator turned commands off. Replacing the program would
 *   let the server run anything, which is what they ruled out.
 * - `not_supervised`: a Windows executor not run by `supervise` (installed for a
 *   direct connection, or by an old installer) has nothing to start its successor.
 * - `no_handover`: running sessions cannot be handed to another program here.
 * - `not_writable`: the new program cannot be stored on the device.
 */
export const EXECUTOR_UPGRADE_BLOCKERS = [
	"shell_disabled",
	"not_supervised",
	"no_handover",
	"not_writable",
] as const;
export type ExecutorUpgradeBlocker = (typeof EXECUTOR_UPGRADE_BLOCKERS)[number];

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
	FeatureExecutorUpgradeV1: EXECUTOR_UPGRADE_FEATURE,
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

export const ExecutorUpgradeBeginParams = protocolType(
	"ExecutorUpgradeBeginParams",
	z
		.object({
			version: z.string().describe("Version of the program about to be sent."),
			sha256: z.string().describe("SHA-256 in hex of the program, uncompressed."),
			size: z.number().int().describe("Size of the program in bytes, uncompressed."),
		})
		.describe("Starts sending a new program, discarding one that was sent only in part."),
);

export const ExecutorUpgradeBeginResult = protocolType(
	"ExecutorUpgradeBeginResult",
	z
		.object({
			ready: z.boolean().describe("Whether the executor can take the program."),
			blocker: z
				.string()
				.optional()
				.describe("When not ready: shell_disabled, not_supervised, no_handover or not_writable."),
			detail: z.string().optional().describe("When not ready: what exactly is in the way."),
		})
		.describe("Whether the executor can switch to a program sent to it."),
);

export const ExecutorUpgradeChunkParams = protocolType(
	"ExecutorUpgradeChunkParams",
	z
		.object({
			sha256: z.string().describe("The program this belongs to, as given to upgradeBegin."),
			offset: z.number().int().describe("Where these bytes start; chunks come in order."),
			dataBase64: z.string().describe("The next bytes of the program as sent."),
		})
		.describe("One piece of the program."),
);

export const ExecutorUpgradeCommitParams = protocolType(
	"ExecutorUpgradeCommitParams",
	z
		.object({
			sha256: z.string().describe("The program to switch to, as given to upgradeBegin."),
			gzip: z.boolean().optional().describe("The bytes sent are the program gzip-compressed."),
		})
		.describe(
			"Checks the program that was sent and switches to it. The reply comes before the switch; the connection then closes and the new program connects.",
		),
);

export const ExecutorUpgradeCommitResult = protocolType(
	"ExecutorUpgradeCommitResult",
	z
		.object({
			queued: z
				.boolean()
				.describe(
					"The switch waits until sessions left from the previous upgrade have ended (Windows).",
				),
		})
		.describe("The switch is under way, or queued."),
);

/** Method → parameter / result types. Results without a type are `{}`. */
export const EXECUTOR_METHODS = {
	"executor.reexec": { goName: "MethodExecutorReexec", params: ExecutorReexecParams },
	"executor.drain": { goName: "MethodExecutorDrain", result: ExecutorDrainResult },
	"executor.proxyEnv": { goName: "MethodExecutorProxyEnv", params: ExecutorProxyEnvParams },
	"executor.upgradeBegin": {
		goName: "MethodExecutorUpgradeBegin",
		params: ExecutorUpgradeBeginParams,
		result: ExecutorUpgradeBeginResult,
	},
	"executor.upgradeChunk": {
		goName: "MethodExecutorUpgradeChunk",
		params: ExecutorUpgradeChunkParams,
	},
	"executor.upgradeCommit": {
		goName: "MethodExecutorUpgradeCommit",
		params: ExecutorUpgradeCommitParams,
		result: ExecutorUpgradeCommitResult,
	},
} as const;

export type ExecutorReexecParams = z.infer<typeof ExecutorReexecParams>;
export type ExecutorDrainResult = z.infer<typeof ExecutorDrainResult>;
export type ExecutorProxyEnvParams = z.infer<typeof ExecutorProxyEnvParams>;
export type ExecutorUpgradeBeginParams = z.infer<typeof ExecutorUpgradeBeginParams>;
export type ExecutorUpgradeBeginResult = z.infer<typeof ExecutorUpgradeBeginResult>;
export type ExecutorUpgradeChunkParams = z.infer<typeof ExecutorUpgradeChunkParams>;
export type ExecutorUpgradeCommitParams = z.infer<typeof ExecutorUpgradeCommitParams>;
export type ExecutorUpgradeCommitResult = z.infer<typeof ExecutorUpgradeCommitResult>;
