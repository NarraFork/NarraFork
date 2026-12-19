/**
 * pretext-document-cache.ts — Cross-switch snapshot cache for the exact-layout document.
 *
 * Why this exists
 * ---------------
 * `usePretextDocument` creates its `PretextLayoutCoordinator` in a `useMemo`, and
 * the narrator route mounts the panel under `key={narratorId}`. Switching
 * narrators therefore destroys the coordinator and `reset()`s the previous
 * document, so returning to a narrator re-fetched its whole tail page (measured
 * at 283KB-1.3MB for long histories) and re-ran the full measure pass, even when
 * the reader had been on that narrator seconds earlier.
 *
 * This module keeps the last loaded `PretextDocumentInput` per narrator so a
 * remount can adopt it synchronously and paint the first screen without a network
 * round trip. The layout itself is deliberately NOT cached: it is a function of
 * width / LOD / viewport, all of which may have changed while away, and rebuilding
 * from a retained input hits `measureCache` (keyed by messageVersion, never
 * cleared on switch) and `prepared-markdown-cache` (keyed by body text), so the
 * rebuild is the cheap part once the data is in hand.
 *
 * INVARIANT THIS RELIES ON: `PretextDocumentInput` is copy-on-write. Every
 * coordinator mutation path (`applyLivePatch`, `appendMessage`, `loadOlder`)
 * rebuilds `{...input, messages: [...]}` and
 * replaces message objects wholesale rather than mutating them in place, which is
 * what makes storing references safe here: no deep clone is needed. If that ever
 * changes, this cache must clone.
 *
 * Streaming state is intentionally NOT cached: the server re-sends a
 * `streaming_snapshot` on every `kind: "messages"` subscribe, so in-flight output
 * heals itself after a remount.
 *
 * Deliberately REACT-FREE so it can be unit tested without a DOM, like
 * `frontend/lib/shiki-token-cache.ts`.
 */

import { installPretextDocumentCacheInvalidator } from "@frontend/lib/pretext-document-cache-invalidation";
import { isNestedRow } from "../message/nested-rows";
import type { PretextDocumentInput } from "./pretext-document-loader";
import { onPretextSessionChange, pretextSessionEpoch } from "./pretext-session-scope";

/** A restorable snapshot of one narrator's loaded document window. */
export interface CachedPretextDocument {
	narratorId: string;
	input: PretextDocumentInput;
}

export interface PretextDocumentCacheLimits {
	/** Max retained narrators (LRU eviction beyond this). */
	maxEntries?: number;
	/** Entries older than this are treated as a miss and dropped. */
	ttlMs?: number;
	/** Max retained messages per entry (tail-anchored truncation). */
	maxMessages?: number;
	/** Estimated retained bytes per narrator, including blocks and the round index. */
	maxEntryBytes?: number;
	/** Estimated retained bytes across all narrators (LRU eviction). */
	maxBytes?: number;
}

export interface PretextDocumentCache {
	/**
	 * Read a snapshot without consuming it. Non-destructive so React StrictMode's
	 * double render/mount cannot make the second pass miss.
	 */
	peek(narratorId: string): PretextDocumentInput | null;
	/** Store a snapshot, subject to the validity gate, truncation and LRU. */
	write(snapshot: CachedPretextDocument): void;
	invalidate(narratorId: string): void;
	clear(): void;
	/** Introspection for tests and diagnostics. */
	stats(): { entries: number; messages: number; bytes: number };
}

const DEFAULT_MAX_ENTRIES = 4;
const DEFAULT_TTL_MS = 10 * 60 * 1000;
/**
 * Retained messages per narrator. Sized to hold several first screens (the tail
 * fetch is 40-100) plus a few upward pages, without pinning a 30k-message history
 * in memory across four narrators.
 */
const DEFAULT_MAX_MESSAGES = 400;
const DEFAULT_MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

interface CacheEntry {
	input: PretextDocumentInput;
	bytes: number;
	storedAt: number;
}

/**
 * A snapshot is only worth caching once it describes a real loaded window.
 *
 * An empty message list means the initial load never finished (or StrictMode is
 * tearing down a throwaway mount). Version zero is a valid server revision for
 * non-empty loaded windows, including shared fork prefixes; it is not a miss.
 */
function isCacheable(input: PretextDocumentInput): boolean {
	return (
		!input.hasNext &&
		input.messages.length > 0 &&
		Number.isSafeInteger(input.messageVersion) &&
		input.messageVersion >= 0
	);
}

/**
 * Charge UTF-16 strings by length and JSON-shaped containers by their fields.
 * This is a retained-memory estimate, not a wire size. It includes arbitrary
 * nested tool input/output without serializing the window or copying strings.
 * Stop early at the budget; reject unexpectedly deep or cyclic structures.
 */
function estimatedBytes(value: unknown, budget: number, depth = 0): number {
	if (budget <= 0 || depth > 64) return Infinity;
	if (typeof value === "string") return 16 + value.length * 2;
	if (value == null || typeof value !== "object") return 8;
	let bytes = 32;
	if (Array.isArray(value)) {
		bytes += 8 * value.length;
		for (const item of value) {
			if (bytes > budget) break;
			bytes += estimatedBytes(item, budget - bytes, depth + 1);
		}
	} else {
		for (const key in value) {
			if (bytes > budget) break;
			if (!Object.hasOwn(value, key)) continue;
			bytes += 16 + key.length * 2;
			bytes += estimatedBytes((value as Record<string, unknown>)[key], budget - bytes, depth + 1);
		}
	}
	return bytes;
}

/** Keep a contiguous suffix of complete row trees, never a cut or orphaned child. */
function fitSnapshot(
	{ narratorId, input }: CachedPretextDocument,
	maxMessages: number,
	maxBytes: number,
): Pick<CacheEntry, "input" | "bytes"> | null {
	const { messages } = input;
	let bytes = estimatedBytes({ narratorId, ...input, messages: [] }, maxBytes);
	let start = messages.length;
	let keptBytes = 0;
	const earliest = Math.max(0, messages.length - maxMessages);
	for (let i = messages.length - 1; i >= earliest && bytes < maxBytes; i--) {
		const row = messages[i];
		bytes += 8 + estimatedBytes(row, maxBytes - bytes - 8);
		if (bytes > maxBytes) break;
		if (isNestedRow(row)) continue;
		start = i;
		keptBytes = bytes;
	}
	if (start === messages.length) return null;
	if (start === 0) return { input, bytes: keptBytes };
	const oldestLoadedSeq = messages[start].seq;
	if (oldestLoadedSeq == null || !Number.isSafeInteger(oldestLoadedSeq) || oldestLoadedSeq < 0)
		return null;
	return {
		input: { ...input, messages: messages.slice(start), hasPrev: true, oldestLoadedSeq },
		bytes: keptBytes,
	};
}

/**
 * Decide whether `next` should replace an already cached `current`.
 *
 * Two hooks can hold independent state for the same narrator (a workspace panel
 * preview beside the full conversation), and both write on unmount. Prefer the
 * newer server version, then the wider window, so a preview can never clobber the
 * real conversation view.
 */
function shouldReplace(current: PretextDocumentInput, next: PretextDocumentInput): boolean {
	if (next.messageVersion !== current.messageVersion) {
		return next.messageVersion > current.messageVersion;
	}
	return next.messages.length >= current.messages.length;
}

export function createPretextDocumentCache(
	limits: PretextDocumentCacheLimits = {},
	now: () => number = Date.now,
): PretextDocumentCache {
	const maxEntries = Math.max(0, limits.maxEntries ?? DEFAULT_MAX_ENTRIES);
	const ttlMs = limits.ttlMs ?? DEFAULT_TTL_MS;
	const maxMessages = limits.maxMessages ?? DEFAULT_MAX_MESSAGES;
	const maxBytes = limits.maxBytes ?? DEFAULT_MAX_BYTES;
	const maxEntryBytes = Math.min(maxBytes, limits.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES);
	const entries = new Map<string, CacheEntry>();
	let bytes = 0;

	const remove = (narratorId: string) => {
		const entry = entries.get(narratorId);
		if (!entry) return;
		bytes -= entry.bytes;
		entries.delete(narratorId);
	};

	return {
		peek(narratorId) {
			if (!narratorId) return null;
			const entry = entries.get(narratorId);
			if (!entry) return null;
			if (now() - entry.storedAt > ttlMs) {
				remove(narratorId);
				return null;
			}
			// LRU touch: a restored narrator is the most recently used one.
			entries.delete(narratorId);
			entries.set(narratorId, entry);
			return entry.input;
		},

		write(snapshot) {
			if (!snapshot.narratorId) return;
			if (snapshot.input.hasNext) {
				// A detached historical slice is not a tail snapshot; skip caching without
				// evicting any previously cached tail for this narrator.
				return;
			}
			if (!isCacheable(snapshot.input)) {
				// An unusable snapshot must not leave a stale predecessor behind: the
				// narrator may have just been compacted, reset or deleted.
				remove(snapshot.narratorId);
				return;
			}
			const existing = entries.get(snapshot.narratorId);
			const fresh = existing != null && now() - existing.storedAt <= ttlMs;
			if (fresh && !shouldReplace(existing.input, snapshot.input)) return;
			const next = fitSnapshot(snapshot, maxMessages, maxEntryBytes);
			// Compare the *retained* suffix too: a larger input can fit fewer trees.
			if (fresh && next && !shouldReplace(existing.input, next.input)) return;
			remove(snapshot.narratorId);
			if (!next) return;
			entries.set(snapshot.narratorId, { ...next, storedAt: now() });
			bytes += next.bytes;
			while (entries.size > maxEntries || bytes > maxBytes) {
				const oldestKey = entries.keys().next().value;
				if (oldestKey === undefined) break;
				remove(oldestKey);
			}
		},

		invalidate: remove,

		clear() {
			entries.clear();
			bytes = 0;
		},

		stats() {
			let messages = 0;
			for (const entry of entries.values()) messages += entry.input.messages.length;
			return { entries: entries.size, messages, bytes };
		},
	};
}

const sharedCache = createPretextDocumentCache();
const unsubscribeSession = onPretextSessionChange(() => sharedCache.clear());
const uninstallInvalidator = installPretextDocumentCacheInvalidator((narratorId) =>
	sharedCache.invalidate(narratorId),
);

export const peekCachedPretextDocument: PretextDocumentCache["peek"] = (narratorId) => {
	pretextSessionEpoch();
	return sharedCache.peek(narratorId);
};
export const writeCachedPretextDocument: PretextDocumentCache["write"] = (snapshot) => {
	pretextSessionEpoch();
	sharedCache.write(snapshot);
};
export const invalidateCachedPretextDocument: PretextDocumentCache["invalidate"] = (narratorId) =>
	sharedCache.invalidate(narratorId);
/**
 * Explicit test/reset entry point. Session changes already clear the cache through
 * the token observer, without importing the lazy vlist graph from useAuth.
 */
export const clearPretextDocumentCache: PretextDocumentCache["clear"] = () => sharedCache.clear();
export const pretextDocumentCacheStats: PretextDocumentCache["stats"] = () => sharedCache.stats();

// Dev only: a hot replacement of this module installs a fresh `sharedCache`, so any
// consumer still holding the old module's bound writer would keep filling a map
// nobody reads. Dropping the outgoing contents keeps the two from disagreeing; the
// cost is one refetch, which is exactly what a cache miss already does.
if (import.meta.hot) {
	import.meta.hot.dispose(() => {
		unsubscribeSession();
		uninstallInvalidator();
		sharedCache.clear();
	});
}
