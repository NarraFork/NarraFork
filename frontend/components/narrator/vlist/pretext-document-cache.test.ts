/**
 * Regression guards for the cross-switch document cache.
 *
 * The behaviours pinned here are the ones whose absence produced the bug this
 * cache fixes (a full tail refetch + cold measure on every narrator switch) or
 * would introduce a worse one (restoring an empty/stale window over a live one).
 */

import { describe, expect, it } from "bun:test";
import type { TreeMessage } from "@frontend/lib/api/types";
import { invalidateCachedPretextDocument } from "@frontend/lib/pretext-document-cache-invalidation";
import { rowWithElements } from "@shared/narrator-blocks/message-blocks";
import {
	clearPretextDocumentCache,
	createPretextDocumentCache,
	peekCachedPretextDocument,
	writeCachedPretextDocument,
} from "./pretext-document-cache";
import type { PretextDocumentInput } from "./pretext-document-loader";

function message(seq: number): TreeMessage {
	return rowWithElements(
		{
			id: `m-${seq}`,
			narratorId: "n1",
			parentToolUseId: null,
			role: "assistant",
			contentText: `message ${seq}`,
			toolCalls: [],
			createdAt: "2026-07-23T00:00:00.000Z",
			seq,
		},
		[{ type: "text", text: `message ${seq}` }],
	) as TreeMessage;
}

function input(
	seqs: readonly number[],
	overrides: Partial<PretextDocumentInput> = {},
): PretextDocumentInput {
	const messages = seqs.map(message);
	return {
		messages,
		messageVersion: 7,
		oldestLoadedSeq: messages.length > 0 ? Math.min(...seqs) : null,
		hasPrev: false,
		...overrides,
	};
}

describe("createPretextDocumentCache", () => {
	it("lets the lightweight facade synchronously invalidate only the loaded room", () => {
		clearPretextDocumentCache();
		try {
			writeCachedPretextDocument({ narratorId: "n1", input: input([1, 2]) });
			writeCachedPretextDocument({ narratorId: "n2", input: input([3]) });
			invalidateCachedPretextDocument("n1");
			expect(peekCachedPretextDocument("n1")).toBeNull();
			expect(peekCachedPretextDocument("n2")?.messages.map((row) => row.seq)).toEqual([3]);
		} finally {
			clearPretextDocumentCache();
		}
	});

	it("round-trips a written document by narrator", () => {
		const cache = createPretextDocumentCache();
		const document = input([1, 2, 3]);
		cache.write({ narratorId: "n1", input: document });
		expect(cache.peek("n1")).toBe(document);
	});

	it("peek is non-destructive so StrictMode's second mount still hits", () => {
		const cache = createPretextDocumentCache();
		cache.write({ narratorId: "n1", input: input([1]) });
		expect(cache.peek("n1")).not.toBeNull();
		expect(cache.peek("n1")).not.toBeNull();
	});

	it("misses for an unknown narrator and for an empty id", () => {
		const cache = createPretextDocumentCache();
		cache.write({ narratorId: "n1", input: input([1]) });
		expect(cache.peek("n2")).toBeNull();
		expect(cache.peek("")).toBeNull();
	});

	it("refuses to cache an unfinished load, and clears any predecessor", () => {
		// Restoring an empty window would paint an empty conversation AND suppress
		// the fetch that fills it — strictly worse than a cold load.
		const cache = createPretextDocumentCache();
		cache.write({ narratorId: "n1", input: input([1, 2]) });
		cache.write({ narratorId: "n1", input: input([]) });
		expect(cache.peek("n1")).toBeNull();
	});

	it("accepts a real non-empty loaded window at server version zero", () => {
		const cache = createPretextDocumentCache();
		const zero = input([1, 2], { messageVersion: 0 });
		cache.write({ narratorId: "n1", input: zero });
		expect(cache.peek("n1")).toBe(zero);
	});

	it("rejects empty and invalid-version snapshots without leaving stale data behind", () => {
		const cache = createPretextDocumentCache();
		for (const version of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
			cache.write({ narratorId: "n1", input: input([1, 2]) });
			cache.write({ narratorId: "n1", input: input([1], { messageVersion: version }) });
			expect(cache.peek("n1")).toBeNull();
		}
		cache.write({ narratorId: "n1", input: input([], { messageVersion: 0 }) });
		expect(cache.peek("n1")).toBeNull();
	});

	it("expires entries past the TTL", () => {
		let clock = 1_000;
		const cache = createPretextDocumentCache({ ttlMs: 500 }, () => clock);
		cache.write({ narratorId: "n1", input: input([1]) });
		clock += 400;
		expect(cache.peek("n1")).not.toBeNull();
		clock += 200;
		expect(cache.peek("n1")).toBeNull();
	});

	it("evicts the least recently used narrator beyond maxEntries", () => {
		const cache = createPretextDocumentCache({ maxEntries: 2 });
		cache.write({ narratorId: "n1", input: input([1]) });
		cache.write({ narratorId: "n2", input: input([2]) });
		// Touch n1 so n2 becomes the least recently used.
		cache.peek("n1");
		cache.write({ narratorId: "n3", input: input([3]) });
		expect(cache.peek("n1")).not.toBeNull();
		expect(cache.peek("n2")).toBeNull();
		expect(cache.peek("n3")).not.toBeNull();
	});

	it("keeps the newer version when two holders write the same narrator", () => {
		// The workspace preview and the full conversation both write on unmount; a
		// preview must not clobber the real view.
		const cache = createPretextDocumentCache();
		const newer = input([1, 2, 3], { messageVersion: 9 });
		cache.write({ narratorId: "n1", input: newer });
		cache.write({ narratorId: "n1", input: input([1], { messageVersion: 4 }) });
		expect(cache.peek("n1")).toBe(newer);
	});

	it("keeps the wider window when versions match", () => {
		const cache = createPretextDocumentCache();
		const wide = input([1, 2, 3, 4]);
		cache.write({ narratorId: "n1", input: wide });
		cache.write({ narratorId: "n1", input: input([4]) });
		expect(cache.peek("n1")).toBe(wide);
	});

	it("truncates to the newest messages and reopens upward paging", () => {
		// Dropping older history is only safe if the view still offers to load it,
		// and if the reverse-scroll cursor describes the retained head.
		const cache = createPretextDocumentCache({ maxMessages: 2 });
		cache.write({ narratorId: "n1", input: input([1, 2, 3, 4]) });
		const restored = cache.peek("n1");
		expect(restored?.messages.map((item) => item.seq)).toEqual([3, 4]);
		expect(restored?.hasPrev).toBe(true);
		expect(restored?.oldestLoadedSeq).toBe(3);
	});

	it("fits an exact byte boundary and drops just the oldest complete tree beyond it", () => {
		const child = { ...message(7), parentMessageId: "m-1" };
		const lastChild = { ...message(8), parentMessageId: "m-2" };
		const document = input([1, 2], {
			messages: [message(1), child, message(2), lastChild],
			newestLoadedSeq: 2,
		});
		const snapshot = { narratorId: "n1", input: document };
		const probe = createPretextDocumentCache();
		probe.write(snapshot);
		const size = probe.stats().bytes;
		const exact = createPretextDocumentCache({ maxEntryBytes: size });
		exact.write(snapshot);
		expect(exact.peek("n1")).toBe(document);
		const tight = createPretextDocumentCache({ maxEntryBytes: size - 1 });
		tight.write(snapshot);
		const kept = tight.peek("n1");
		expect(kept?.messages).toEqual([document.messages[2], lastChild]);
		expect(kept?.messages.at(-1)).toBe(lastChild);
		expect(kept).toMatchObject({ oldestLoadedSeq: 2, newestLoadedSeq: 2, hasPrev: true });
		if (!kept) throw new Error("missing retained tail");
		probe.write({ narratorId: "n2", input: kept });
		expect(probe.stats().bytes - size).toBe(tight.stats().bytes);
		expect(document.messages).toHaveLength(4);
	});

	it("never caches a detached child or skips the newest tree to fit an older one", () => {
		const messages = [message(1), message(2), { ...message(3), parentMessageId: "m-2" }];
		const childOnly = createPretextDocumentCache({ maxMessages: 1 });
		childOnly.write({ narratorId: "n1", input: input([1, 2], { messages }) });
		expect(childOnly.peek("n1")).toBeNull();
		const cache = createPretextDocumentCache({ maxEntryBytes: 8_192 });
		cache.write({ narratorId: "n1", input: input([1]) });
		cache.write({ narratorId: "n2", input: input([1]) });
		const child = rowWithElements(messages[2], [
			{ type: "tool_use", name: "Write", input: { content: "文".repeat(5_000) } },
		]) as TreeMessage;
		cache.write({
			narratorId: "n1",
			input: input([1, 2], { messageVersion: 8, messages: [messages[0], messages[1], child] }),
		});
		expect(cache.peek("n1")).toBeNull();
		expect(cache.peek("n2")).not.toBeNull();
		expect(cache.stats().entries).toBe(1);
	});

	it("charges the round index and avoids serializing or walking the discarded prefix", () => {
		const cache = createPretextDocumentCache({ maxMessages: 1, maxEntryBytes: 4_096 });
		const document = input([1, 2]);
		Object.defineProperty(document.messages[0], "contentText", {
			get() {
				throw new Error("a discarded message was inspected");
			},
		});
		Object.defineProperty(document.messages[1], "toJSON", {
			value: () => {
				throw new Error("a message was serialized");
			},
		});
		cache.write({ narratorId: "n1", input: document });
		expect(cache.peek("n1")?.messages[0]).toBe(document.messages[1]);
		const rounds = {
			hasMore: true,
			rounds: [
				{ seq: 1, messageId: "m-1", userText: "x".repeat(4_096), startedAt: null, repliedAt: null },
			],
		};
		cache.write({ narratorId: "n1", input: { ...document, rounds, messageVersion: 8 } });
		expect(cache.stats()).toEqual({ entries: 0, messages: 0, bytes: 0 });
	});

	it("evicts by aggregate bytes in LRU order and releases the charge on every removal", () => {
		const document = input([1]);
		const probe = createPretextDocumentCache();
		probe.write({ narratorId: "n1", input: document });
		const size = probe.stats().bytes;
		let clock = 1_000;
		const cache = createPretextDocumentCache({ maxBytes: 2 * size, ttlMs: 50 }, () => clock);
		const put = (narratorId: string) => cache.write({ narratorId, input: document });
		put("n1");
		put("n2");
		expect(cache.stats().bytes).toBe(2 * size);
		cache.peek("n1");
		put("n3");
		expect(cache.peek("n2")).toBeNull();
		expect(cache.peek("n1")).toBe(document);
		put("n3");
		expect(cache.stats()).toEqual({ entries: 2, messages: 2, bytes: 2 * size });
		cache.invalidate("n1");
		expect(cache.stats().bytes).toBe(size);
		clock += 51;
		expect(cache.peek("n3")).toBeNull();
		expect(cache.stats().bytes).toBe(0);
		put("n1");
		cache.clear();
		expect(cache.stats().bytes).toBe(0);
	});

	it("retains the default count caps independently of byte pressure", () => {
		const cache = createPretextDocumentCache();
		const document = input(Array.from({ length: 401 }, (_row, seq) => seq));
		for (const narratorId of ["n1", "n2", "n3", "n4", "n5"]) {
			cache.write({ narratorId, input: document });
		}
		expect(cache.stats()).toMatchObject({ entries: 4, messages: 1_600 });
		expect(cache.peek("n1")).toBeNull();
		expect(cache.peek("n5")?.oldestLoadedSeq).toBe(1);
	});

	it("does not downgrade a wider same-version snapshot after byte truncation", () => {
		const cache = createPretextDocumentCache({ maxEntryBytes: 8_192 });
		const wide = input([1, 2]);
		cache.write({ narratorId: "n1", input: wide });
		const candidate = input([0, 1, 2]);
		candidate.messages[1].contentText = "x".repeat(8_192);
		cache.write({ narratorId: "n1", input: candidate });
		expect(cache.peek("n1")).toBe(wide);
	});

	it("leaves a within-budget document untouched by reference", () => {
		const cache = createPretextDocumentCache({ maxMessages: 10 });
		const document = input([1, 2], { hasPrev: false });
		cache.write({ narratorId: "n1", input: document });
		expect(cache.peek("n1")).toBe(document);
	});

	it("invalidate drops a single narrator, clear drops everything", () => {
		const cache = createPretextDocumentCache();
		cache.write({ narratorId: "n1", input: input([1]) });
		cache.write({ narratorId: "n2", input: input([2]) });
		cache.invalidate("n1");
		expect(cache.peek("n1")).toBeNull();
		expect(cache.peek("n2")).not.toBeNull();
		cache.clear();
		expect(cache.peek("n2")).toBeNull();
	});

	it("reports entry and message counts", () => {
		const cache = createPretextDocumentCache();
		cache.write({ narratorId: "n1", input: input([1, 2]) });
		cache.write({ narratorId: "n2", input: input([3]) });
		expect(cache.stats()).toMatchObject({ entries: 2, messages: 3 });
		expect(cache.stats().bytes).toBeGreaterThan(0);
	});

	it("refuses to cache a detached historical slice (hasNext: true) or clobber a cached tail", () => {
		const cache = createPretextDocumentCache();
		const tail = input([98, 99], { hasPrev: true, hasNext: false, messageVersion: 7 });
		cache.write({ narratorId: "n1", input: tail });
		cache.write({
			narratorId: "n1",
			input: input([0, 1, 2], { hasPrev: false, hasNext: true, messageVersion: 10 }),
		});
		expect(cache.peek("n1")).toBe(tail);
		cache.write({
			narratorId: "n2",
			input: input([0, 1], { hasPrev: false, hasNext: true }),
		});
		expect(cache.peek("n2")).toBeNull();
	});
});
