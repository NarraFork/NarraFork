/**
 * The NarraFork ↔ executor protocol, defined once for both sides. Modules are
 * listed here in the order their Go code is generated; new protocol areas (and
 * backend parts that move to Go) add a module here.
 */
import * as codemode from "./codemode";
import * as connection from "./connection";
import * as editor from "./editor";
import * as exec from "./exec";
import * as executor from "./executor";
import * as fs from "./fs";
import * as git from "./git";
import * as pty from "./pty";
import { protocolModule } from "./registry";
import * as search from "./search";
import * as session from "./session";
import * as transfer from "./transfer";

export * from "./codemode";
export * from "./connection";
export * from "./editor";
export * from "./exec";
export * from "./executor";
export * from "./fs";
export * from "./git";
export * from "./pty";
export { executorProtocolRegistry, type ProtocolMethod, type ProtocolModule } from "./registry";
export * from "./search";
export * from "./session";
export * from "./transfer";

/** Generated Go files: one per module, with its constants and structs. */
export const executorProtocolModules = [
	protocolModule("connection", {
		constants: connection.CONNECTION_FRAME_TYPES,
		methods: {},
		types: connection.CONNECTION_TYPES,
	}),
	protocolModule("session", {
		features: session.SESSION_FEATURES,
		channels: session.SESSION_CHANNELS,
		methods: session.SESSION_METHODS,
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
	}),
	protocolModule("executor", {
		features: executor.EXECUTOR_FEATURES,
		methods: executor.EXECUTOR_METHODS,
		types: [
			executor.ExecutorReexecParams,
			executor.ExecutorDrainResult,
			executor.ExecutorProxyEnvParams,
			executor.ExecutorUpgradeBeginParams,
			executor.ExecutorUpgradeBeginResult,
			executor.ExecutorUpgradeChunkParams,
			executor.ExecutorUpgradeCommitParams,
			executor.ExecutorUpgradeCommitResult,
		],
	}),
	protocolModule("exec", {
		channels: exec.EXEC_CHANNELS,
		methods: exec.EXEC_METHODS,
		types: exec.EXEC_TYPES,
	}),
	protocolModule("fs", { features: fs.FS_FEATURES, methods: fs.FS_METHODS, types: fs.FS_TYPES }),
	protocolModule("search", {
		features: search.SEARCH_FEATURES,
		methods: search.SEARCH_METHODS,
		types: search.SEARCH_TYPES,
	}),
	protocolModule("git", {
		features: git.GIT_FEATURES,
		methods: git.GIT_METHODS,
		types: git.GIT_TYPES,
	}),
	protocolModule("pty", {
		features: pty.PTY_FEATURES,
		channels: pty.PTY_CHANNELS,
		methods: pty.PTY_METHODS,
		types: pty.PTY_TYPES,
	}),
	protocolModule("transfer", {
		features: transfer.TRANSFER_FEATURES,
		methods: transfer.TRANSFER_METHODS,
		types: transfer.TRANSFER_TYPES,
	}),
	protocolModule("codemode", {
		constants: { ...codemode.CODE_MODE_FRAME_TYPES, ...codemode.CODE_MODE_ERROR_CODES },
		methods: {},
		types: codemode.CODE_MODE_TYPES,
	}),
	protocolModule("editor", { features: editor.EDITOR_FEATURES, methods: editor.EDITOR_METHODS }),
] as const;

const allMethods = {
	...session.SESSION_METHODS,
	...executor.EXECUTOR_METHODS,
	...exec.EXEC_METHODS,
	...fs.FS_METHODS,
	...search.SEARCH_METHODS,
	...git.GIT_METHODS,
	...pty.PTY_METHODS,
	...transfer.TRANSFER_METHODS,
	...editor.EDITOR_METHODS,
} as const;

/** Every RPC method the executor answers. */
export type ExecutorMethod = keyof typeof allMethods;
export const EXECUTOR_METHOD_NAMES = Object.keys(allMethods) as ExecutorMethod[];
