import { createHash, randomUUID } from "node:crypto";
import { normalizeLegacyUltra } from "@shared/reasoning-effort";
import { getInstallationId } from "../installation-id";

export interface CodexRequestLineage {
	kind: "subagent" | "side";
	/** Root upstream session/cache identity; never projected into non-Codex providers. */
	sessionId?: string;
	parentThreadId?: string;
	parentTurnId?: string;
	rootTurnId?: string;
	forkedFromThreadId?: string;
	agentName?: string;
}

export interface CodexRequestTurnContext {
	turnId?: string;
	rootTurnId?: string;
	/** Explicit upstream session override for isolated prefix replays. */
	sessionId?: string;
	promptCacheKey?: string;
	lineage?: CodexRequestLineage;
	/** Final fingerprint originator, including an operator's explicit extraHeaders value. */
	originator?: string;
}

export interface CodexRequestIdentity {
	conversationId: string;
	/** Root cache/session identity. Side chats keep a different body session_id. */
	sessionId: string;
	threadId: string;
	lineage?: CodexRequestLineage;
	clientMetadata: {
		session_id: string;
		thread_id: string;
		"x-codex-installation-id": string;
		"x-codex-window-id": string;
		turn_id?: string;
		parent_turn_id?: string;
		root_turn_id?: string;
		"x-openai-subagent"?: string;
		"x-codex-parent-thread-id"?: string;
		"x-codex-turn-metadata"?: string;
		originator?: string;
	};
	/** Serialized minimal turn identity, shared by client_metadata and the direct header. */
	turnMetadata?: string;
}

const CODEX_TURN_METADATA_HEADER = "x-codex-turn-metadata";
const MAX_CODEX_TURN_METADATA_LENGTH = 4096;
const CODEX_IDENTITY_HEADERS = new Set([
	"x-codex-turn-state",
	"session-id",
	"thread-id",
	"x-client-request-id",
	"x-codex-window-id",
	"x-codex-parent-thread-id",
	"x-openai-subagent",
	CODEX_TURN_METADATA_HEADER,
]);

/**
 * Keep the turn blob valid JSON as well as ASCII and bounded. Normal internal ids
 * fit in the first pass; progressively shorter values only matter for malformed or
 * hostile operator-supplied identifiers, which must not create an oversized header.
 */
function serializeCodexTurnMetadata(fields: Record<string, string>): string {
	for (const valueLimit of [256, 128, 64, 32, 16, 8, 0]) {
		const bounded = Object.fromEntries(
			Object.entries(fields).map(([key, value]) => [
				key,
				value.replace(/[^\x20-\x7E]/g, "_").slice(0, valueLimit),
			]),
		);
		const serialized = JSON.stringify(bounded);
		if (serialized.length <= MAX_CODEX_TURN_METADATA_LENGTH) return serialized;
	}
	return "{}";
}

/**
 * Derive the stable window UUID for a conversation.
 *
 * Deterministic (sha256 of the conversation id, formatted as a v4-style UUID)
 * so every request builder — HTTP body, WS envelope, emulation headers — agrees
 * on the same window without shared mutable state.
 */
export function deriveCodexWindowId(conversationId: string): string {
	const bytes = createHash("sha256")
		.update(`narrafork-codex-window:${conversationId}`)
		.digest()
		.subarray(0, 16);
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	const hex = bytes.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function createCodexRequestIdentity(
	conversationId: string = randomUUID(),
	/** The credential's own device id; absent = this instance's installation id. */
	installationId: string = getInstallationId(),
	context: CodexRequestTurnContext = {},
): CodexRequestIdentity {
	const lineage = context.lineage ? { ...context.lineage } : undefined;
	const sessionId =
		context.sessionId ?? lineage?.sessionId ?? context.promptCacheKey ?? conversationId;
	const threadId = conversationId;
	const windowId = deriveCodexWindowId(conversationId);
	// A side chat routes through its host's cache/session but retains its own
	// upstream conversation in the body. Subagents instead share the root session.
	const bodySessionId = lineage?.kind === "side" ? conversationId : sessionId;
	const parentTurnId = lineage?.kind === "subagent" ? lineage.parentTurnId : undefined;
	const rootTurnId = context.rootTurnId ?? lineage?.rootTurnId ?? context.turnId;
	const clientMetadata: CodexRequestIdentity["clientMetadata"] = {
		session_id: bodySessionId,
		thread_id: threadId,
		"x-codex-installation-id": installationId,
		"x-codex-window-id": windowId,
		...(context.turnId ? { turn_id: context.turnId } : {}),
		...(parentTurnId ? { parent_turn_id: parentTurnId } : {}),
		...(rootTurnId ? { root_turn_id: rootTurnId } : {}),
		...(lineage?.kind === "subagent" ? { "x-openai-subagent": "collab_spawn" } : {}),
		...(lineage?.kind === "subagent" && lineage.parentThreadId
			? { "x-codex-parent-thread-id": lineage.parentThreadId }
			: {}),
	};

	let turnMetadata: string | undefined;
	if (context.turnId) {
		const fields: Record<string, string> = {
			installation_id: installationId,
			session_id: bodySessionId,
			thread_id: threadId,
			...(lineage?.agentName ? { agent_name: lineage.agentName } : {}),
			turn_id: context.turnId,
			window_id: windowId,
			request_kind: "turn",
			...(lineage?.kind === "subagent" && lineage.parentThreadId
				? { parent_thread_id: lineage.parentThreadId }
				: {}),
			...(lineage?.kind === "subagent" && lineage.parentTurnId
				? { parent_turn_id: lineage.parentTurnId }
				: {}),
			root_turn_id: rootTurnId ?? context.turnId,
			...(lineage?.kind === "subagent"
				? { subagent_kind: "thread_spawn", thread_source: "subagent" }
				: {}),
			...(lineage?.kind === "side" && lineage.forkedFromThreadId
				? { forked_from_thread_id: lineage.forkedFromThreadId }
				: {}),
			...(lineage?.kind === "side" ? { thread_source: "tui_side_chat" } : {}),
		};
		turnMetadata = serializeCodexTurnMetadata(fields);
		clientMetadata[CODEX_TURN_METADATA_HEADER] = turnMetadata;
	}
	if (context.originator) clientMetadata.originator = context.originator;

	return {
		conversationId,
		sessionId,
		threadId,
		...(lineage ? { lineage } : {}),
		clientMetadata,
		...(turnMetadata ? { turnMetadata } : {}),
	};
}

/**
 * Project one identity onto the wire after all caller/extra headers have merged.
 * Managed names are replaced case-insensitively, and stale lineage headers are
 * removed for main/side requests. Authorization, User-Agent, originator, account,
 * and unrelated operator headers are deliberately left alone.
 */
export function applyCodexIdentityHeaders(
	headers: Record<string, string>,
	identity: CodexRequestIdentity,
): void {
	for (const key of Object.keys(headers)) {
		if (CODEX_IDENTITY_HEADERS.has(key.toLowerCase())) delete headers[key];
	}
	headers["session-id"] = identity.sessionId;
	headers["thread-id"] = identity.threadId;
	headers["x-client-request-id"] = identity.threadId;
	headers["x-codex-window-id"] = identity.clientMetadata["x-codex-window-id"];
	if (identity.lineage?.kind === "subagent") {
		headers["x-openai-subagent"] = "collab_spawn";
		if (identity.lineage.parentThreadId) {
			headers["x-codex-parent-thread-id"] = identity.lineage.parentThreadId;
		}
	}
	if (identity.turnMetadata) headers[CODEX_TURN_METADATA_HEADER] = identity.turnMetadata;
}

/** Mirror the final Responses body in the official backend's HTTP/upgrade routing hint. */
export function applyCodexRoutingHint(
	headers: Record<string, string>,
	body: Record<string, unknown>,
) {
	const key = "x-codex-routing-hint";
	for (const name of Object.keys(headers)) {
		if (name.toLowerCase() === key) delete headers[name];
	}
	const { model, service_tier: tier } = body;
	// A model value is not necessarily a valid HTTP header or hint component.
	if (typeof model !== "string" || !/^[a-zA-Z0-9._:/-]{1,256}$/.test(model)) return;
	if (tier != null && tier !== "priority" && tier !== "ultrafast") return;
	headers[key] = tier ? `model=${model};tier=${tier}` : `model=${model}`;
}

/**
 * Apply the stable Codex TUI Responses body contract shared by HTTP, WebSocket,
 * and one-shot utility requests.
 */
export function applyCodexStableRequestFields(
	body: Record<string, unknown>,
	options: {
		identity: CodexRequestIdentity;
		reasoningEffort?: string;
	},
): void {
	// Codex cache/session routing is owned by the same identity as the headers. The
	// generic provider cache key remains independent for non-Codex protocol switches.
	body.prompt_cache_key = options.identity.sessionId;
	body.tool_choice = "auto";
	// Parallel tool calls stay ON. `false` belongs to the responses-lite contract
	// (see codex-websocket.ts buildHandshakeHeaders), which NarraFork deliberately
	// does not implement — the lite header was dropped in favour of keeping hosted
	// tools. Sending `false` outside that contract has no upstream justification and
	// silently degrades every Codex turn to one tool call at a time.
	body.parallel_tool_calls = true;
	const effort = normalizeLegacyUltra(options.reasoningEffort);
	body.reasoning = {
		...(effort !== undefined ? { effort } : {}),
		// Without an explicit summary mode the Responses API emits no
		// reasoning_summary_text events, and encrypted_content is opaque — the
		// narrator's visible thinking would go blank across all three transports.
		summary: "auto",
		// No `context` here: codex-rs (core/src/client.rs build_reasoning) sends
		// `context: "all_turns"` only when the model catalog opts into
		// responses-lite. Non-lite requests omit the field so the server default
		// (current_turn) applies; NarraFork emits only the non-lite shape.
	};
	body.include = ["reasoning.encrypted_content"];
	body.text = { verbosity: "low" };
	body.client_metadata = options.identity.clientMetadata;
}
