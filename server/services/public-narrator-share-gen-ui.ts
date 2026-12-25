import { isPrivateCardToolName } from "@shared/artifact-tool";
import {
	GEN_UI_PUBLIC_SUMMARY,
	GEN_UI_PUBLIC_SUMMARY_CODE,
	publicGenUiSummary,
} from "@shared/gen-ui-public";
import { isHistoryProtectedContent } from "@shared/narrator-blocks/retention";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { db } from "../db";
import { narratorMessages, narratorToolCalls } from "../db/schema";
import { AppError } from "../lib/errors";
import { archivedGenUiReceiptSql, genUiReceiptBody, genUiReceiptSql } from "./gen-ui/receipt";

export interface PublicToolIdentity {
	toolUseId: string;
	toolCallId?: string | null;
	messageId?: string;
	toolName?: string;
}

const MAX_IDENTITIES = 4096;
const IDENTITY_TTL_MS = 5 * 60_000;
const MAX_PROJECTION_NODES = 20_000;
const MAX_PROJECTION_DEPTH = 64;
const MAX_IDENTITY_READS = 256;
const MAX_IDENTITY_CANDIDATES = 32;
type Identity = "private" | "public" | "unknown";
const identities = new Map<string, { identity: Identity; expires: number }>();
const keyFor = (narratorId: string, identity: PublicToolIdentity) =>
	JSON.stringify([
		narratorId,
		identity.toolUseId,
		identity.toolCallId ?? "",
		identity.messageId ?? "",
	]);

function cache(key: string, identity: Identity): void {
	// A missing row may be inserted as soon as the streamed input finishes parsing.
	if (identity === "unknown") return;
	// Provider IDs can collide across messages. A named non-UI frame must not
	// downgrade a UI identity used by an older/id-only frame on the same lane.
	const previous = identities.get(key);
	if (previous?.identity === "private" && previous.expires > Date.now() && identity === "public")
		return;
	identities.delete(key);
	identities.set(key, { identity, expires: Date.now() + IDENTITY_TTL_MS });
	if (identities.size > MAX_IDENTITIES) {
		const oldest = identities.keys().next().value;
		if (oldest !== undefined) identities.delete(oldest);
	}
}

/** Only call with dispatcher-owned tool names, never a client/model privacy flag. */
export function rememberPublicToolIdentity(narratorId: string, identity: PublicToolIdentity): void {
	if (
		!identity.toolName ||
		!identity.toolUseId ||
		[
			narratorId,
			identity.toolUseId,
			identity.toolCallId,
			identity.messageId,
			identity.toolName,
		].some((value) => value != null && value.length > 256)
	)
		return;
	const value = isPrivateCardToolName(identity.toolName) ? "private" : "public";
	cache(keyFor(narratorId, identity), value);
	cache(keyFor(narratorId, { toolUseId: identity.toolUseId }), value);
}

function toolIdentity(narratorId: string, identity: PublicToolIdentity): Identity {
	if (isPrivateCardToolName(identity.toolName)) return "private";
	if (!identity.toolUseId || identity.toolUseId.length > 256) return "unknown";
	const key = keyFor(narratorId, identity);
	const cached = identities.get(key);
	if (cached && cached.expires > Date.now()) return cached.identity;
	identities.delete(key);
	try {
		// Indexed PK / narrator+toolUseId lookup; never select tool bodies or scan history.
		let rows = db
			.select({ toolName: narratorToolCalls.toolName })
			.from(narratorToolCalls)
			.where(
				and(
					eq(narratorToolCalls.toolUseId, identity.toolUseId),
					identity.toolCallId
						? eq(narratorToolCalls.id, identity.toolCallId)
						: identity.messageId
							? eq(narratorToolCalls.messageId, identity.messageId)
							: eq(narratorToolCalls.narratorId, narratorId),
				),
			)
			.limit(MAX_IDENTITY_CANDIDATES + 1)
			.all();
		if (rows.length === 0 && !identity.toolCallId && !identity.messageId) {
			// Parent broadcasts / fork snapshots may refer to a child/original author.
			// This is classification, not access: the caller already authorized the
			// payload. An indexed capped fallback restores ordinary child-tool output
			// after reconnect without trusting another connection's in-memory history.
			rows = db
				.select({ toolName: narratorToolCalls.toolName })
				.from(narratorToolCalls)
				.where(eq(narratorToolCalls.toolUseId, identity.toolUseId))
				.limit(MAX_IDENTITY_CANDIDATES + 1)
				.all();
		}
		const result: Identity = rows.some((row) => isPrivateCardToolName(row.toolName))
			? "private"
			: rows.length > 0 && rows.length <= MAX_IDENTITY_CANDIDATES
				? "public"
				: "unknown";
		// Only immutable PK identities and private decisions may outlive this call.
		// A provider ID alone can be reused by a later invocation with another name.
		if (identity.toolCallId || result === "private") cache(key, result);
		return result;
	} catch {
		return "unknown";
	}
}

/** Classification only, NOT authorization. Call after the share/source narrator check. */
export function isPublicToolSourceAllowed(
	narratorId: string,
	identity: PublicToolIdentity,
): boolean {
	return toolIdentity(narratorId, identity) === "public";
}

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function identityFor(value: Record<string, unknown>): PublicToolIdentity | undefined {
	const toolUseId =
		value.toolUseId ?? value.tool_use_id ?? (value.type === "tool_use" ? value.id : undefined);
	if (typeof toolUseId !== "string") return undefined;
	const toolCallId =
		value.toolCallId ?? value.tcId ?? (value.toolName && !value.type ? value.id : undefined);
	return {
		toolUseId,
		...(typeof toolCallId === "string" ? { toolCallId } : {}),
		...(typeof value.messageId === "string" ? { messageId: value.messageId } : {}),
		...(typeof value.toolName === "string"
			? { toolName: value.toolName }
			: value.type === "tool_use" && typeof value.name === "string"
				? { toolName: value.name }
				: {}),
	};
}

// Traverse transcript structure only. A Bash JSON result containing a key called
// "toolName" remains byte-for-byte intact; this is not a general JSON scrubber.
const CONTAINERS = [
	"messages",
	"message",
	"contentJson",
	"content",
	"children",
	"toolCalls",
	"toolChunks",
	"topLevel",
	"orphanChildren",
	"subagentActivities",
	"activity",
	"_subagentActivity",
	"latestToolCalls",
	"request",
	"block",
] as const;

type Position = "transcript" | "content" | "data";

// Nested tool/user JSON cannot opt into message or reasoning projection with
// a lookalike role, type or contentJson key.
function childPosition(position: Position, value: Record<string, unknown>, key: string): Position {
	if (position !== "transcript" || value.type === "tool_use" || value.type === "tool_result")
		return "data";
	return key === "contentJson" ? "content" : "transcript";
}

/** Batch immutable PK identities: a normal 100-message page must not issue N+1 queries. */
function payloadIdentities(payload: unknown) {
	const ids = new Set<string>();
	const markedReceipts = new WeakSet<object>();
	const candidates = new Set<string>();
	const unmarked = new Map<
		string,
		{ messageId: string; body: { questionId: string; createdAt?: string } }
	>();
	let visited = 0;
	const collect = (value: unknown, depth: number, position: Position) => {
		if (++visited > MAX_PROJECTION_NODES || depth > MAX_PROJECTION_DEPTH)
			throw new AppError(
				"Public transcript projection limit",
				503,
				"PUBLIC_SHARE_PROJECTION_LIMIT",
			);
		if (Array.isArray(value)) {
			if (value.length > MAX_PROJECTION_NODES - visited)
				throw new AppError(
					"Public transcript projection limit",
					503,
					"PUBLIC_SHARE_PROJECTION_LIMIT",
				);
			for (const entry of value) collect(entry, depth + 1, position);
			return;
		}
		if (!object(value)) return;
		const identity = identityFor(value);
		if (identity?.toolCallId && !isPrivateCardToolName(identity.toolName))
			ids.add(identity.toolCallId);
		for (const key of CONTAINERS) {
			if (object(value[key]) || Array.isArray(value[key]))
				collect(value[key], depth + 1, childPosition(position, value, key));
		}
		if (position !== "transcript" || value.role !== "user") return;
		// A pre-marker or edited receipt can look exactly like ordinary prose.
		// Only an indexed message link distinguishes it; never guess from text.
		const blocks = Array.isArray(value.contentJson) ? value.contentJson : [];
		if (isHistoryProtectedContent(blocks)) return;
		for (const block of blocks) {
			const body = genUiReceiptBody(block);
			if (body?.origin === "input_request") {
				markedReceipts.add(value);
				return;
			}
			if (
				typeof value.id === "string" &&
				body?.questionId &&
				/^[\w-]{1,128}$/.test(body.questionId)
			) {
				const createdAt =
					typeof body.createdAt === "string" && body.createdAt.length <= 64
						? body.createdAt
						: undefined;
				unmarked.set(value.id, {
					messageId: value.id,
					body: { questionId: body.questionId, createdAt },
				});
			}
		}
		if (typeof value.id === "string" && (blocks.length || value.contentText))
			candidates.add(value.id);
	};
	collect(payload, 0, "transcript");
	const toolRows = new Map<string, { toolUseId: string; toolName: string }>();
	const keys = [...ids];
	if (keys.length + candidates.size > MAX_IDENTITIES)
		throw new AppError("Public transcript identity limit", 503, "PUBLIC_SHARE_PROJECTION_LIMIT");
	for (let start = 0; start < keys.length; start += 128) {
		const batch = keys.slice(start, start + 128);
		for (const row of db
			.select({
				id: narratorToolCalls.id,
				toolUseId: narratorToolCalls.toolUseId,
				toolName: narratorToolCalls.toolName,
			})
			.from(narratorToolCalls)
			.where(inArray(narratorToolCalls.id, batch))
			.limit(batch.length)
			.all())
			toolRows.set(row.id, row);
	}
	const legacyReceipts = new Set<string>();
	const messageIds = [...candidates];
	for (let start = 0; start < messageIds.length; start += 128) {
		const batch = messageIds.slice(start, start + 128);
		// Bind only direct legacy injection ids, never their bodies or answer text.
		const legacy = batch.map((id) => unmarked.get(id)).filter(Boolean);
		const archived = legacy.length
			? sql`EXISTS (SELECT 1 FROM json_each(${JSON.stringify(legacy)}) el
			WHERE json_extract(el.value, '$.messageId') = narrator_messages.id AND ${sql.raw(archivedGenUiReceiptSql)})`
			: undefined;
		for (const row of db
			.select({ id: narratorMessages.id })
			.from(narratorMessages)
			.where(and(inArray(narratorMessages.id, batch), or(genUiReceiptSql, archived)))
			.limit(batch.length)
			.all())
			legacyReceipts.add(row.id);
	}
	return { toolRows, markedReceipts, legacyReceipts };
}

/** Covers history trees, enriched blocks, persisted tool rows, snapshots and catch-up. */
export function projectPublicNarratorPayload<T>(narratorId: string, payload: T): T {
	const { toolRows, markedReceipts, legacyReceipts } = payloadIdentities(payload);
	let visited = 0;
	let reads = 0;
	let redactedTools = 0;
	const decisions = new Map<string, Identity>();
	const classify = (identity: PublicToolIdentity, scope: string): Identity => {
		if (isPrivateCardToolName(identity.toolName)) return "private";
		if (identity.toolCallId) {
			const row = toolRows.get(identity.toolCallId);
			if (row?.toolUseId === identity.toolUseId)
				return isPrivateCardToolName(row.toolName) ? "private" : "public";
		}
		// Without a durable PK, a dispatcher-selected name is the strongest
		// available identity (e.g. a streamed call not yet inserted in SQLite).
		if (identity.toolName) return "public";
		const key = keyFor(scope, identity);
		const previous = decisions.get(key);
		if (previous) return previous;
		if (++reads > MAX_IDENTITY_READS)
			throw new AppError(
				"Public transcript projection limit",
				503,
				"PUBLIC_SHARE_PROJECTION_LIMIT",
			);
		const result = toolIdentity(scope, identity);
		decisions.set(key, result);
		return result;
	};
	const visit = (
		value: unknown,
		depth: number,
		scope: string,
		position: Position = "transcript",
	): unknown => {
		if (++visited > MAX_PROJECTION_NODES || depth > MAX_PROJECTION_DEPTH)
			throw new AppError(
				"Public transcript projection limit",
				503,
				"PUBLIC_SHARE_PROJECTION_LIMIT",
			);
		if (Array.isArray(value)) {
			let changed = false;
			const projected = value.map((entry) => {
				const next = visit(entry, depth + 1, scope, position);
				changed ||= next !== entry;
				return next;
			});
			return changed ? projected : value;
		}
		if (!object(value)) return value;
		const localScope = typeof value.narratorId === "string" ? value.narratorId : scope;
		if (
			isPrivateCardToolName(value.toolName) ||
			(value.type === "tool_use" && isPrivateCardToolName(value.name))
		) {
			redactedTools++;
			return publicGenUiSummary(value);
		}
		const identity = identityFor(value);
		if (identity) {
			const state = classify(identity, localScope);
			if (state === "private" || (state === "unknown" && value.type === "tool_result")) {
				redactedTools++;
				return publicGenUiSummary(value);
			}
		}
		let result = value;
		if (
			position === "transcript" &&
			value.role === "user" &&
			typeof value.originLabel === "string" &&
			value.originLabel.startsWith("canvas:")
		)
			result = { ...value, originLabel: "canvas" };
		if (
			position === "transcript" &&
			value.role === "user" &&
			(markedReceipts.has(value) || (typeof value.id === "string" && legacyReceipts.has(value.id)))
		) {
			// The whole turn belongs to the form, including native modelText, legacy
			// sibling text and denormalized fallbacks. Keep projecting child messages.
			result = {
				...result,
				contentJson: [
					{ type: "text", text: GEN_UI_PUBLIC_SUMMARY, publicSummary: GEN_UI_PUBLIC_SUMMARY_CODE },
				],
				contentText: null,
			};
			for (const key of ["content", "modelText", "originalContentJson", "composerDocument"])
				if (key in result) result[key] = null;
		}
		if (
			position === "content" &&
			(value.type === "reasoning" || value.type === "thinking") &&
			Object.hasOwn(value, "providerMetadata")
		) {
			// Replay state is never public display content. Match stripProviderMetadata's
			// encryption-presence bit, without loading history or walking opaque payloads.
			const metadata: Record<string, unknown> = object(value.providerMetadata)
				? value.providerMetadata
				: {};
			let fields = 0;
			let encrypted = metadata.hasEncryptedReasoning === true;
			for (const key in metadata) {
				if (!Object.hasOwn(metadata, key)) continue;
				if (++visited > MAX_PROJECTION_NODES)
					throw new AppError(
						"Public transcript projection limit",
						503,
						"PUBLIC_SHARE_PROJECTION_LIMIT",
					);
				fields++;
				const provider = metadata[key];
				if (
					object(provider) &&
					typeof provider.reasoningEncryptedContent === "string" &&
					provider.reasoningEncryptedContent.length > 0
				)
					encrypted = true;
			}
			if (fields !== 1 || metadata.hasEncryptedReasoning !== true) {
				const { providerMetadata: _dropped, ...rest } = value;
				result = encrypted ? { ...rest, providerMetadata: { hasEncryptedReasoning: true } } : rest;
			}
		}
		for (const key of CONTAINERS) {
			if (!object(result[key]) && !Array.isArray(result[key])) continue;
			const previousRedactedTools = redactedTools;
			const next = visit(result[key], depth + 1, localScope, childPosition(position, value, key));
			if (next !== result[key]) {
				if (result === value) result = { ...value };
				result[key] = next;
				// A denormalized full-text fallback can contain the original tool result
				// even after its structured block was replaced. Metadata-only projection
				// must instead retain the public text fallback unchanged.
				if (
					(key === "contentJson" || key === "content") &&
					"contentText" in result &&
					redactedTools !== previousRedactedTools
				)
					result.contentText = null;
			}
		}
		return result;
	};
	return visit(payload, 0, narratorId) as T;
}

/** Call BEFORE anonymous serialization/queueing, including replay and safeSend. */
export function projectPublicNarratorEvent<T extends { type: string }>(
	narratorId: string,
	event: T,
): T | null {
	try {
		if (event.type === "canvas_changed" || event.type === "canvas_request_changed") return null;
		const value = event as Record<string, unknown>;
		if (
			event.type === "leaked_tool_call_notice" &&
			Array.isArray(value.toolNames) &&
			value.toolNames.some(isPrivateCardToolName)
		)
			return null;
		const identity =
			identityFor(value) ?? (object(value.request) ? identityFor(value.request) : undefined);
		if (identity) {
			const state = toolIdentity(narratorId, identity);
			// Named dispatcher frames can precede persistence. Their selected tool name
			// is trusted; reconnect/id-only frames must instead resolve durable identity.
			const privateOrUnknown = state === "private" || (state === "unknown" && !identity.toolName);
			if (privateOrUnknown) {
				if (event.type === "tool_started" || event.type === "tool_completed")
					return publicGenUiSummary(value) as T;
				return null;
			}
		}
		return projectPublicNarratorPayload(narratorId, event);
	} catch {
		// An oversized/malformed snapshot is unavailable, never a reason to leak it.
		return null;
	}
}
