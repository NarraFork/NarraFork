/**
 * The NarraFork ↔ executor protocol, defined once for both sides. Modules are
 * listed here in the order their Go code is generated; new protocol areas (and
 * backend parts that move to Go) add a module beside `session`.
 */
import * as executor from "./executor";
import * as session from "./session";

export * from "./executor";
export { executorProtocolRegistry } from "./registry";
export * from "./session";

/** Generated Go files: one per module, with its constants. */
export const executorProtocolModules = [
	{
		name: "session",
		constants: {
			...session.SESSION_FEATURES,
			...session.SESSION_CHANNELS,
			...Object.fromEntries(
				Object.entries(session.SESSION_METHODS).map(([method, spec]) => [spec.goName, method]),
			),
		} as Record<string, string>,
		types: [
			session.SessionOpenParams,
			session.SessionInfo,
			session.SessionIdParams,
			session.SessionAttachParams,
			session.SessionAttachResult,
			session.SessionGapFrame,
			session.SessionWriteParams,
			session.SessionWriteResult,
			session.SessionResizeParams,
			session.SessionKillParams,
			session.SessionListResult,
		],
	},
	{
		name: "executor",
		constants: {
			...executor.EXECUTOR_FEATURES,
			...Object.fromEntries(
				Object.entries(executor.EXECUTOR_METHODS).map(([method, spec]) => [spec.goName, method]),
			),
		} as Record<string, string>,
		types: [executor.ExecutorReexecParams, executor.ExecutorDrainResult],
	},
] as const;
