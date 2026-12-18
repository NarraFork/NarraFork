/**
 * The connection frames that carry every RPC: the handshake (direct-mode
 * authentication, then hello and hello_ack), the request, stream, result and
 * cancel frames, and liveness pings. All frames are JSON objects whose `type`
 * names the frame. Binary transfer chunks travel in their own frame format
 * (executor/internal/wire), not as JSON.
 */
import { z } from "zod";
import { protocolType } from "./registry";

/** The `type` of each JSON frame. */
export const CONNECTION_FRAME_TYPES = {
	FrameAuthInit: "auth_init",
	FrameAuthChallenge: "auth_challenge",
	FrameAuthProof: "auth_proof",
	FrameHello: "hello",
	FrameHelloAck: "hello_ack",
	FrameRequest: "rpc",
	FrameStream: "rpc_stream",
	FrameResult: "rpc_result",
	FrameCancel: "rpc_cancel",
	FramePing: "ping",
	FramePong: "pong",
} as const;

const T = CONNECTION_FRAME_TYPES;
const authVersion = z.literal(1).meta({ goType: "int" });

export const Frame = protocolType(
	"Frame",
	z
		.object({ type: z.string() })
		.describe("Any frame, read for its type before it is decoded as that frame."),
);

export const AuthInitFrame = protocolType(
	"AuthInitFrame",
	z
		.object({
			type: z.literal(T.FrameAuthInit),
			authVersion,
			deviceRef: z.string(),
			executorNonce: z.string(),
		})
		.describe("Direct mode step 1: the executor names the device and adds its nonce."),
);

export const AuthChallengeFrame = protocolType(
	"AuthChallengeFrame",
	z
		.object({
			type: z.literal(T.FrameAuthChallenge),
			authVersion,
			deviceRef: z.string(),
			executorNonce: z.string(),
			serverNonce: z.string(),
			proof: z.string(),
		})
		.describe("Direct mode step 2: the server proves it holds the stored token hash."),
);

export const AuthProofFrame = protocolType(
	"AuthProofFrame",
	z
		.object({
			type: z.literal(T.FrameAuthProof),
			authVersion,
			deviceRef: z.string(),
			executorNonce: z.string(),
			serverNonce: z.string(),
			proof: z.string(),
		})
		.describe("Direct mode step 3: the executor proves it holds the plaintext token."),
);

export const Platform = protocolType(
	"Platform",
	z.object({
		os: z.string(),
		arch: z.string(),
		shellPath: z.string().optional(),
		shellType: z.string().optional(),
		shellLoginWrap: z.boolean().optional(),
	}),
);

export const Capabilities = protocolType(
	"Capabilities",
	z
		.looseObject({
			git: z.boolean(),
			ripgrep: z.boolean(),
			pty: z.boolean(),
			shell: z.boolean(),
			features: z
				.array(z.string())
				.optional()
				.describe(
					"Feature names the executor supports. Features are only ever added; a change of meaning gets a new name.",
				),
		})
		.describe("What the executor can do. Unknown keys are kept, so newer executors can add some."),
);

export const PathRuleFrame = protocolType(
	"PathRuleFrame",
	z
		.object({ action: z.string(), path: z.string() })
		.describe("One path guard rule the executor enforces."),
);

export const HelloFrame = protocolType(
	"HelloFrame",
	z
		.object({
			type: z.literal(T.FrameHello),
			protocolVersion: z.number().int().meta({ goType: "int" }),
			deviceRef: z.string().describe("Device slug or id, used to look up the record."),
			token: z
				.string()
				.optional()
				.describe(
					"Registration token (reverse mode). Omitted in direct mode, where the nonce exchange has already authenticated both peers.",
				),
			agentVersion: z.string(),
			platform: Platform,
			defaultCwd: z.string().optional(),
			capabilities: Capabilities,
			pathRules: z
				.array(PathRuleFrame)
				.optional()
				.describe(
					"The ordered path guard rules in force. Report only: the server never sends rules to a device, because the executor's own config is what keeps the guard when the server is compromised. Absent means not reported; pathRulesUnrestricted tells an empty list from no report.",
				),
			pathRulesUnrestricted: z
				.boolean()
				.optional()
				.describe("The device has no path rules configured at all."),
			draining: z
				.boolean()
				.optional()
				.describe(
					"This executor takes no new sessions and serves only the ones it holds, while a successor on the same device serves everything else (upgrades under `supervise`). The server keeps it beside the device's current connection rather than in its place.",
				),
		})
		.describe(
			"Reverse mode starts with hello and its token. Direct mode sends hello only after the nonce exchange; the server waits for it before registering the device.",
		),
);

export const Limits = protocolType(
	"Limits",
	z.object({
		maxRpcBytes: z.number().int(),
		rpcTimeoutMs: z.number().int(),
	}),
);

export const HelloAckFrame = protocolType(
	"HelloAckFrame",
	z
		.object({
			type: z.literal(T.FrameHelloAck),
			ok: z.boolean(),
			error: z.string().optional().describe("Why, when ok is false."),
			sessionId: z.string().optional().describe("Server-assigned id for logs."),
			limits: Limits.optional().describe("Limits the executor must honour."),
		})
		.describe("The server accepts or rejects a hello."),
);

export const RequestFrame = protocolType(
	"RequestFrame",
	z
		.object({
			type: z.literal(T.FrameRequest),
			id: z.string(),
			method: z.string().describe("An executor method name."),
			params: z.record(z.string(), z.unknown()).meta({ goType: "map[string]any" }),
		})
		.describe(
			"A call from the server. The executor answers with any number of stream frames, then one result frame.",
		),
);

export const StreamFrame = protocolType(
	"StreamFrame",
	z.object({
		type: z.literal(T.FrameStream),
		id: z.string(),
		channel: z.string().optional().describe("Which output, for methods with more than one."),
		chunkB64: z.string().describe("Base64-encoded bytes."),
	}),
);

export const ResultFrame = protocolType(
	"ResultFrame",
	z.object({
		type: z.literal(T.FrameResult),
		id: z.string(),
		ok: z.boolean(),
		result: z.unknown().optional().meta({ goType: "any" }).describe("The method's result."),
		error: z.string().optional().describe("Why, when ok is false."),
	}),
);

export const CancelFrame = protocolType(
	"CancelFrame",
	z
		.object({ type: z.literal(T.FrameCancel), id: z.string() })
		.describe("The server aborts an RPC in flight."),
);

export const PingFrame = protocolType("PingFrame", z.object({ type: z.literal(T.FramePing) }));
export const PongFrame = protocolType("PongFrame", z.object({ type: z.literal(T.FramePong) }));

export const CONNECTION_TYPES = [
	Frame,
	AuthInitFrame,
	AuthChallengeFrame,
	AuthProofFrame,
	Platform,
	Capabilities,
	PathRuleFrame,
	HelloFrame,
	Limits,
	HelloAckFrame,
	RequestFrame,
	StreamFrame,
	ResultFrame,
	CancelFrame,
	PingFrame,
	PongFrame,
] as const;

export type Frame = z.infer<typeof Frame>;
export type AuthInitFrame = z.infer<typeof AuthInitFrame>;
export type AuthChallengeFrame = z.infer<typeof AuthChallengeFrame>;
export type AuthProofFrame = z.infer<typeof AuthProofFrame>;
export type Platform = z.infer<typeof Platform>;
export type Capabilities = z.infer<typeof Capabilities>;
export type PathRuleFrame = z.infer<typeof PathRuleFrame>;
export type HelloFrame = z.infer<typeof HelloFrame>;
export type Limits = z.infer<typeof Limits>;
export type HelloAckFrame = z.infer<typeof HelloAckFrame>;
export type RequestFrame = z.infer<typeof RequestFrame>;
export type StreamFrame = z.infer<typeof StreamFrame>;
export type ResultFrame = z.infer<typeof ResultFrame>;
export type CancelFrame = z.infer<typeof CancelFrame>;
export type PingFrame = z.infer<typeof PingFrame>;
export type PongFrame = z.infer<typeof PongFrame>;
