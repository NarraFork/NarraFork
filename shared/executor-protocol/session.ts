/**
 * The executor's durable session protocol (`session.*`), defined once.
 *
 * TypeScript takes its types from these schemas (`z.infer`); the executor's Go
 * structs are generated from them by `scripts/generate-executor-protocol.ts`
 * into `remote-executor/internal/protocol/`. Change a field here, regenerate,
 * and both sides change together; CI fails when the Go output is stale.
 *
 * Sequence numbers are byte offsets since the session started; `session.attach`
 * resumes from `since`. Its stream frames are, in order: optional
 * `session.gap` ({@link SessionGapFrame}: those bytes are no longer retained),
 * contiguous `session.data` (raw bytes), and a final `session.exit`
 * ({@link SessionAttachResult}) before the rpc_result. See
 * docs/GENERAL_EXECUTOR-DESIGN.md.
 */
import { z } from "zod";
import { protocolType } from "./registry";

/** Durable PTY sessions owned by the executor process, with a resumable journal. */
export const SESSION_DURABLE_FEATURE = "session.durable.v1";
/**
 * `kind: "exec"` sessions: a shell command without a terminal. stdout and
 * stderr share the journal, stdin is empty (session.write fails), and the
 * executor enforces `timeoutMs` itself, attached or not.
 */
export const SESSION_EXEC_FEATURE = "session.exec.v1";
/**
 * Exec sessions run exactly what the caller computed: `cmd` as the argv (not
 * `command` through the executor's login shell) and, with `exactEnv`, exactly
 * `env` as the environment. Executors without it ignore both fields, so a caller
 * that needs them checks this first.
 */
export const SESSION_EXEC_EXACT_FEATURE = "session.exec.exact.v1";
/**
 * Session output and exit facts are recorded on the device's disk. After the
 * executor restarts, its sessions are still attachable; one that was running
 * when it stopped has state "lost" and its attach result carries `lost: true`
 * after the recorded output.
 */
export const SESSION_JOURNAL_DISK_FEATURE = "session.journal.disk.v1";

export const SESSION_FEATURES = {
	FeatureSessionDurableV1: SESSION_DURABLE_FEATURE,
	FeatureSessionExecV1: SESSION_EXEC_FEATURE,
	FeatureSessionExecExactV1: SESSION_EXEC_EXACT_FEATURE,
	FeatureSessionJournalDiskV1: SESSION_JOURNAL_DISK_FEATURE,
} as const;

/** Stream channels of `session.attach`. */
export const SESSION_CHANNELS = {
	ChannelData: "session.data",
	ChannelGap: "session.gap",
	ChannelExit: "session.exit",
} as const;

const sessionId = z.string().describe("Caller-chosen id, [A-Za-z0-9_-]{1,128}.");
const seq = z.number().int().nonnegative();
const exitCode = z.number().int().meta({ goType: "int" });

export const SessionOpenParams = protocolType(
	"SessionOpenParams",
	z
		.object({
			sessionId: sessionId.describe(
				"Caller-chosen id, [A-Za-z0-9_-]{1,128}; rejected if already registered.",
			),
			kind: z.enum(["pty", "exec"]).optional().describe('Absent means "pty".'),
			cmd: z
				.array(z.string())
				.optional()
				.describe(
					"pty: argv (default the login shell). exec: argv to run instead of command through the login shell's -c (session.exec.exact.v1).",
				),
			command: z
				.string()
				.optional()
				.describe("exec: run with the login shell's -c (when cmd is absent)."),
			cwd: z.string(),
			cols: z.number().int().positive().optional(),
			rows: z.number().int().positive().optional(),
			env: z.record(z.string(), z.string()).optional(),
			freshEnv: z
				.boolean()
				.optional()
				.describe(
					"A minimal environment instead of the executor's own, with env on top (the caller sends the whole environment).",
				),
			exactEnv: z
				.boolean()
				.optional()
				.describe(
					"Exactly env as the environment: nothing from the executor's own or a minimal base (session.exec.exact.v1).",
				),
			timeoutMs: z
				.number()
				.int()
				.nonnegative()
				.optional()
				.describe("exec: stop the command after this long; 0 or absent means no deadline."),
			reportStarting: z
				.boolean()
				.optional()
				.describe(
					'An id reserved by an open still starting its process fails with "session is still starting" instead of "session already exists" (callers that wait and ask again).',
				),
		})
		.describe("Starts a session and returns as soon as it runs; it outlives the request."),
);

export const SessionInfo = protocolType(
	"SessionInfo",
	z
		.object({
			sessionId,
			kind: z.string(),
			state: z
				.enum(["running", "exited", "lost"])
				.describe(
					'"lost": a previous executor process stopped while it ran; its output up to then is served, its outcome is unknown.',
				),
			exitCode: exitCode.optional(),
			startedAt: z.string(),
			exitedAt: z.string().optional(),
			timedOut: z
				.boolean()
				.optional()
				.describe("exec sessions: the executor's own deadline stopped the command."),
			storageError: z
				.string()
				.optional()
				.describe("Output stopped being recorded on disk (still served from memory)."),
			pid: z
				.number()
				.int()
				.positive()
				.optional()
				.meta({ goType: "int" })
				.describe("Process id of the session's process on the executor's machine, while it runs."),
			firstSeq: seq.describe("Oldest retained output byte."),
			endSeq: seq.describe("Next output byte to be written."),
		})
		.describe("A session's externally visible state."),
);

export const SessionIdParams = protocolType(
	"SessionIdParams",
	z.object({ sessionId }).describe("Parameters of session.info and session.release."),
);

export const SessionAttachParams = protocolType(
	"SessionAttachParams",
	z.object({
		sessionId,
		since: seq.describe("First unseen byte; must not exceed the session's endSeq."),
	}),
);

export const SessionAttachResult = protocolType(
	"SessionAttachResult",
	z
		.object({
			exitCode,
			endSeq: seq,
			timedOut: z
				.boolean()
				.optional()
				.describe("exec sessions: the executor's own deadline stopped the command."),
			lost: z
				.boolean()
				.optional()
				.describe("The executor restarted while the session ran; exitCode is meaningless."),
			outputIncomplete: z
				.boolean()
				.optional()
				.describe(
					"Restored with output that could not all be recorded; bytes after endSeq are gone. The exit is real.",
				),
		})
		.describe("How an attached session ended; also the payload of the session.exit frame."),
);

export const SessionGapFrame = protocolType(
	"SessionGapFrame",
	z
		.object({ from: seq, to: seq })
		.describe("Payload of session.gap: bytes [from, to) are no longer retained."),
);

export const SessionWriteParams = protocolType(
	"SessionWriteParams",
	z.object({
		sessionId,
		dataB64: z.string().describe("Base64-encoded input."),
		writeId: z
			.string()
			.optional()
			.describe("Retrying with the same id is acknowledged without writing again."),
	}),
);

export const SessionWriteResult = protocolType(
	"SessionWriteResult",
	z.object({ duplicate: z.boolean() }),
);

export const SessionResizeParams = protocolType(
	"SessionResizeParams",
	z.object({ sessionId, cols: z.number().int().positive(), rows: z.number().int().positive() }),
);

export const SessionKillParams = protocolType(
	"SessionKillParams",
	z.object({
		sessionId,
		release: z
			.boolean()
			.optional()
			.describe("Release the session as soon as its exit is recorded (at once if exited)."),
	}),
);

export const SessionListResult = protocolType(
	"SessionListResult",
	z.object({ sessions: z.array(SessionInfo) }),
);

/** Method → parameter / result types. Results without a type are `{}`. */
export const SESSION_METHODS = {
	"session.open": { goName: "MethodSessionOpen", params: SessionOpenParams, result: SessionInfo },
	"session.attach": {
		goName: "MethodSessionAttach",
		params: SessionAttachParams,
		result: SessionAttachResult,
	},
	"session.write": {
		goName: "MethodSessionWrite",
		params: SessionWriteParams,
		result: SessionWriteResult,
	},
	"session.resize": { goName: "MethodSessionResize", params: SessionResizeParams },
	"session.kill": { goName: "MethodSessionKill", params: SessionKillParams },
	"session.info": { goName: "MethodSessionInfo", params: SessionIdParams, result: SessionInfo },
	"session.list": { goName: "MethodSessionList", result: SessionListResult },
	"session.release": { goName: "MethodSessionRelease", params: SessionIdParams },
} as const;

export type SessionMethod = keyof typeof SESSION_METHODS;
export type SessionOpenParams = z.infer<typeof SessionOpenParams>;
export type SessionInfo = z.infer<typeof SessionInfo>;
export type SessionIdParams = z.infer<typeof SessionIdParams>;
export type SessionAttachParams = z.infer<typeof SessionAttachParams>;
export type SessionAttachResult = z.infer<typeof SessionAttachResult>;
export type SessionGapFrame = z.infer<typeof SessionGapFrame>;
export type SessionWriteParams = z.infer<typeof SessionWriteParams>;
export type SessionWriteResult = z.infer<typeof SessionWriteResult>;
export type SessionResizeParams = z.infer<typeof SessionResizeParams>;
export type SessionKillParams = z.infer<typeof SessionKillParams>;
export type SessionListResult = z.infer<typeof SessionListResult>;
