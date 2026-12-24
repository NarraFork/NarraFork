import { generateShortId } from "@server/lib/id";
import { notifyHumanAttentionChanged } from "@server/services/human-attention-events";
import type { GenUiKitRequest } from "@shared/gen-ui-kit";
import { GEN_UI_TOOL_NAME } from "@shared/gen-ui-tool-policy";
import type { HumanAttentionItem } from "@shared/human-attention";
import type { WorkspaceContext } from "@shared/workspace-context";
import { workspaceKey } from "./files";

/**
 * The confirmation gate in front of a component kit build.
 *
 * A build runs the project's own bundler and rewrites the bundle every preview uses, so
 * the agent never starts one on its own: the host records a request, the user confirms
 * it in the UI, and only then does `kit_build` proceed.
 *
 * Deliberately process memory, not a workspace file or a tool result: the agent can write
 * both, and an approval the agent can author is not an approval. A restart drops pending
 * requests, which costs the user one more click and nothing else.
 */
interface Entry extends GenUiKitRequest {
	narratorId: string;
	workspaceKey: string;
	toolCallId?: string;
	toolUseId?: string;
	expires: number;
	timer?: ReturnType<typeof setTimeout>;
	/** Concurrent confirmations share delivery, not the caller's authorized overview. */
	notification?: Promise<void>;
}

const TTL_MS = 24 * 60 * 60_000;
const MAX_ENTRIES = 2_000;
const entries = new Map<string, Entry>();
const bySession = new Map<string, Map<string, Entry>>();

function remove(entry: Entry) {
	if (entries.get(entry.id) !== entry) return;
	clearTimeout(entry.timer);
	entries.delete(entry.id);
	const session = bySession.get(entry.narratorId);
	session?.delete(entry.workspaceKey);
	if (!session?.size) bySession.delete(entry.narratorId);
	if (entry.state === "pending" || entry.notification) notifyHumanAttentionChanged();
}

/** Invalidate an open bar at the actual deadline, without polling every session. */
function scheduleExpiry(entry: Entry) {
	clearTimeout(entry.timer);
	entry.timer = setTimeout(
		() => {
			if (entry.expires <= Date.now()) remove(entry);
			else scheduleExpiry(entry);
		},
		Math.max(0, entry.expires - Date.now()),
	);
	entry.timer.unref();
}

function live(narratorId: string, key: string): Entry | undefined {
	const entry = bySession.get(narratorId)?.get(key);
	if (entry && entry.expires <= Date.now()) {
		remove(entry);
		return undefined;
	}
	return entry;
}

function expose(entry: Entry): GenUiKitRequest {
	return {
		id: entry.id,
		kind: entry.kind,
		state: entry.state,
		reason: entry.reason,
		createdAt: entry.createdAt,
	};
}

/** The request the user can still act on, or that the agent may now fulfil. */
export function getKitRequest(
	narratorId: string,
	workspaceKey: string,
	view: "agent" | "reader" = "agent",
): GenUiKitRequest | null {
	const entry = live(narratorId, workspaceKey);
	if (!entry) return null;
	const request = expose(entry);
	// Reopening the card during delivery must not hide retry if delivery later fails.
	if (view === "reader" && entry.notification) request.state = "pending";
	return request;
}

async function currentWorkspace(id: string) {
	const { workspaceContextService } = await import("@server/services/workspace-context-service");
	return workspaceContextService.get(id);
}

/** Caller checks session drive access. No kit file, build reason, or guessed message anchor. */
export async function getSessionKitAttention(
	narratorId: string,
	workspace: (id: string) => Promise<WorkspaceContext> = currentWorkspace,
): Promise<HumanAttentionItem | null> {
	if (!bySession.has(narratorId)) return null;
	const entry = live(narratorId, workspaceKey(await workspace(narratorId)));
	if (!entry || (entry.state !== "pending" && !entry.notification)) return null;
	return {
		id: `kit:${entry.id}`,
		kind: "permission",
		source: "permission",
		requestId: entry.id,
		toolName: GEN_UI_TOOL_NAME,
		toolCallId: entry.toolCallId ?? "",
		toolUseId: entry.toolUseId,
		narratorId,
		narratorTitle: null,
		parentNarratorId: null,
		rootNarratorId: null,
		createdAt: entry.createdAt,
		blocking: false,
		canAct: true,
		summary: "",
	};
}

/** Only kit_build requests approval. Reuse an open request until dismissed or spent. */
export function requestKitBuild(
	narratorId: string,
	workspaceKey: string,
	kind: GenUiKitRequest["kind"],
	reason: string,
	source?: Pick<Entry, "toolCallId" | "toolUseId">,
): GenUiKitRequest {
	const existing = live(narratorId, workspaceKey);
	if (existing) return expose(existing);
	const entry: Entry = {
		id: generateShortId(12),
		kind,
		state: "pending",
		reason: reason.slice(0, 400),
		createdAt: new Date().toISOString(),
		narratorId,
		workspaceKey,
		toolCallId: source?.toolCallId,
		toolUseId: source?.toolUseId,
		expires: Date.now() + TTL_MS,
	};
	const session = bySession.get(narratorId) ?? new Map<string, Entry>();
	session.set(workspaceKey, entry);
	bySession.set(narratorId, session);
	entries.set(entry.id, entry);
	if (entries.size > MAX_ENTRIES) {
		const oldest = entries.values().next().value;
		if (oldest) remove(oldest);
	}
	scheduleExpiry(entry);
	notifyHumanAttentionChanged();
	return expose(entry);
}

function byId(narratorId: string, requestId: string): Entry | undefined {
	const entry = entries.get(requestId);
	// The id alone is not authority: it must belong to this narrator's request.
	return entry?.narratorId === narratorId ? live(narratorId, entry.workspaceKey) : undefined;
}

/** User confirmation. Idempotent; null when the request is gone or was never this narrator's. */
export function approveKitRequest(
	narratorId: string,
	requestId: string,
	notify?: (request: GenUiKitRequest) => Promise<void>,
): { request: GenUiKitRequest; newlyApproved: boolean; notification?: Promise<void> } | null {
	const entry = byId(narratorId, requestId);
	if (!entry) return null;
	if (entry.state === "approved") {
		return { request: expose(entry), newlyApproved: false, notification: entry.notification };
	}
	const expires = entry.expires;
	// An agent woken by the notification must already be allowed to build.
	entry.state = "approved";
	entry.expires = Date.now() + TTL_MS;
	const request = expose(entry);
	if (notify) {
		entry.notification = Promise.resolve().then(async () => {
			try {
				await notify(request);
			} catch (error) {
				// Restore only this entry, never reinsert a spent or replaced request.
				entry.state = "pending";
				entry.expires = expires;
				throw error;
			} finally {
				delete entry.notification;
				if (entries.get(entry.id) === entry) {
					scheduleExpiry(entry);
					notifyHumanAttentionChanged();
				}
			}
		});
	} else notifyHumanAttentionChanged();
	return { request, newlyApproved: true, notification: entry.notification };
}

export function dismissKitRequest(narratorId: string, requestId: string): boolean {
	const entry = byId(narratorId, requestId);
	if (!entry || entry.state !== "pending") return false;
	remove(entry);
	return true;
}

export function hasKitApproval(narratorId: string, workspaceKey: string): boolean {
	const entry = live(narratorId, workspaceKey);
	return entry?.state === "approved";
}

/** A successful build spends the approval; the next build needs a new confirmation. */
export function consumeKitApproval(narratorId: string, workspaceKey: string): void {
	const entry = live(narratorId, workspaceKey);
	if (entry?.state === "approved") remove(entry);
}

/** Test seam: process memory must not leak between cases. */
export function resetKitRequestsForTest(): void {
	for (const entry of entries.values()) clearTimeout(entry.timer);
	entries.clear();
	bySession.clear();
}
