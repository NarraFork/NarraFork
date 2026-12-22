import { generateShortId } from "@server/lib/id";
import type { GenUiKitRequest } from "@shared/gen-ui-kit";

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
	workspaceKey: string;
	expires: number;
	/** Concurrent confirmations share delivery, not the caller's authorized overview. */
	notification?: Promise<void>;
}

const TTL_MS = 24 * 60 * 60_000;
const MAX_ENTRIES = 2_000;
const entries = new Map<string, Entry>();

const keyFor = (narratorId: string, workspaceKey: string) =>
	JSON.stringify([narratorId, workspaceKey]);

function live(narratorId: string, workspaceKey: string): Entry | undefined {
	const key = keyFor(narratorId, workspaceKey);
	const entry = entries.get(key);
	if (entry && entry.expires <= Date.now()) {
		entries.delete(key);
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

/** Only kit_build requests approval. Reuse an open request until dismissed or spent. */
export function requestKitBuild(
	narratorId: string,
	workspaceKey: string,
	kind: GenUiKitRequest["kind"],
	reason: string,
): GenUiKitRequest {
	const existing = live(narratorId, workspaceKey);
	if (existing) return expose(existing);
	const entry: Entry = {
		id: generateShortId(12),
		kind,
		state: "pending",
		reason: reason.slice(0, 400),
		createdAt: new Date().toISOString(),
		workspaceKey,
		expires: Date.now() + TTL_MS,
	};
	const key = keyFor(narratorId, workspaceKey);
	entries.set(key, entry);
	if (entries.size > MAX_ENTRIES) {
		const oldest = entries.keys().next().value;
		if (oldest !== undefined) entries.delete(oldest);
	}
	return expose(entry);
}

function byId(narratorId: string, requestId: string): Entry | undefined {
	for (const [key, entry] of entries) {
		// The id alone is not authority: it must belong to this narrator's request.
		if (entry.id !== requestId || JSON.parse(key)[0] !== narratorId) continue;
		return entry.expires > Date.now() ? entry : undefined;
	}
	return undefined;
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
			}
		});
	}
	return { request, newlyApproved: true, notification: entry.notification };
}

export function dismissKitRequest(narratorId: string, requestId: string): boolean {
	const entry = byId(narratorId, requestId);
	if (!entry || entry.state !== "pending") return false;
	entries.delete(keyFor(narratorId, entry.workspaceKey));
	return true;
}

export function hasKitApproval(narratorId: string, workspaceKey: string): boolean {
	const entry = live(narratorId, workspaceKey);
	return entry?.state === "approved";
}

/** A successful build spends the approval; the next build needs a new confirmation. */
export function consumeKitApproval(narratorId: string, workspaceKey: string): void {
	const entry = live(narratorId, workspaceKey);
	if (entry?.state === "approved") entries.delete(keyFor(narratorId, workspaceKey));
}

/** Test seam: process memory must not leak between cases. */
export function resetKitRequestsForTest(): void {
	entries.clear();
}
