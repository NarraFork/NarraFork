import { describe, expect, it } from "bun:test";
import type { PretextDocumentPageResult, TreeMessage } from "@frontend/lib/api/types";
import { rowWithElements } from "@shared/narrator-blocks/message-blocks";
import {
	firstScreenPageSizeForLod,
	loadPretextDocument,
	loadPretextDocumentAround,
	loadPretextDocumentNewer,
	loadPretextDocumentOlder,
	loadPretextDocumentTail,
	type PretextDocumentFetchPage,
	type PretextDocumentInput,
	refreshPretextDocumentWindow,
} from "./pretext-document-loader";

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

function page(
	start: number,
	end: number,
	flags: { hasNext?: boolean; hasPrev?: boolean } = {},
	options: {
		messageVersion?: number;
	} = {},
): PretextDocumentPageResult {
	return {
		messages: Array.from({ length: end - start + 1 }, (_, offset) => message(start + offset)),
		minSeq: start,
		maxSeq: end,
		hasNext: flags.hasNext ?? false,
		hasPrev: flags.hasPrev ?? false,
		messageVersion: options.messageVersion ?? 7,
	};
}

describe("loadPretextDocumentTail", () => {
	it("loads only the newest page and exposes the reverse-scroll cursor", async () => {
		const requests: Array<{ afterSeq?: number; beforeSeq?: number; limit: number }> = [];
		const result = await loadPretextDocumentTail("n1", {
			pageSize: 50,
			fetchPage: async (_id, opts) => {
				requests.push({ afterSeq: opts.afterSeq, beforeSeq: opts.beforeSeq, limit: opts.limit });
				return page(8, 9, { hasPrev: true }, {});
			},
		});
		// A single tail request with no cursor — never the whole history.
		expect(requests).toEqual([{ afterSeq: undefined, beforeSeq: undefined, limit: 50 }]);
		expect(result.messages.map((item) => item.seq)).toEqual([8, 9]);
		expect(result.oldestLoadedSeq).toBe(8);
		expect(result.hasPrev).toBe(true);
	});

	it("does not present a detached or cursorless page as the tail", async () => {
		for (const invalid of [
			page(1, 2, { hasNext: true }),
			{ ...page(1, 1, { hasPrev: true }), messages: [], minSeq: null, maxSeq: null },
		]) {
			await expect(
				loadPretextDocumentTail("n1", { fetchPage: async () => invalid }),
			).rejects.toThrow("sequence bounds");
		}
	});

	it("rejects an invalid message version", async () => {
		await expect(
			loadPretextDocumentTail("n1", {
				fetchPage: async () => page(0, 1, {}, { messageVersion: -1 }),
			}),
		).rejects.toThrow("invalid message version");
	});

	it("uses firstScreenPageSize for the tail request when provided", async () => {
		let limit = 0;
		await loadPretextDocumentTail("n1", {
			firstScreenPageSize: 40,
			pageSize: 100,
			fetchPage: async (_id, opts) => {
				limit = opts.limit;
				return page(60, 99, { hasPrev: true });
			},
		});
		// firstScreenPageSize wins over pageSize for the first screen.
		expect(limit).toBe(40);
	});

	it("falls back to pageSize for the tail when no firstScreenPageSize is set", async () => {
		let limit = 0;
		await loadPretextDocumentTail("n1", {
			pageSize: 50,
			fetchPage: async (_id, opts) => {
				limit = opts.limit;
				return page(50, 99, { hasPrev: true });
			},
		});
		expect(limit).toBe(50);
	});
});

describe("refreshPretextDocumentWindow", () => {
	const previous: PretextDocumentInput = {
		messages: page(1, 150).messages,
		messageVersion: 7,
		oldestLoadedSeq: 1,
		hasPrev: false,
	};
	const locateMessage = async () => ({ messageId: "m-1", topLevelMessageId: "m-1", seq: 1 });

	it("reports a stale window when a pinned continuation page is rejected as changed", async () => {
		const pinned: (number | undefined)[] = [];
		const result = await refreshPretextDocumentWindow("n1", previous, {
			locateMessage,
			fetchPage: async (_narratorId, opts) => {
				pinned.push(opts.messageVersion);
				if (opts.messageVersion != null)
					throw Object.assign(new Error("changed"), {
						status: 409,
						data: { code: "PRETEXT_DOCUMENT_CHANGED" },
					});
				return page(1, 100, { hasNext: true });
			},
		});
		expect(result).toBeUndefined();
		expect(pinned).toEqual([undefined, 7]);
	});

	it("counts only real top-level rows as transport cursors and preserves nested rows", async () => {
		const child = { ...message(900), parentMessageId: "m-1" };
		const last = page(3, 3, {}, { messageVersion: 0 });
		const result = await refreshPretextDocumentWindow("n1", previous, {
			locateMessage,
			fetchPage: async (_id, opts) => {
				if (opts.afterSeq === 0) {
					return {
						...page(1, 1, { hasNext: true }, { messageVersion: 0 }),
						messages: [message(1), child],
					};
				}
				expect(opts.afterSeq).toBe(1);
				expect(opts.messageVersion).toBe(0);
				return last;
			},
		});
		expect(result?.messages.map((row) => row.seq)).toEqual([1, 900, 3]);
		expect(result?.newestLoadedSeq).toBe(3);
		expect(result?.messageVersion).toBe(0);
	});

	it("rejects a missing, repeated or invented continuation cursor without committing a prefix", async () => {
		for (const invalid of [
			{ ...page(2, 2), messages: [] },
			{ ...page(2, 2), messages: [], minSeq: null, maxSeq: null },
			{ ...page(2, 2), messages: [{ ...message(2), parentMessageId: "m-1" }] },
			{ ...page(2, 2), maxSeq: 40 },
			{ ...page(2, 2), minSeq: Number.NaN },
			{ ...page(2, 4), messages: [message(2), { ...message(2), id: "copy" }, message(4)] },
			{ ...page(2, 4), messages: [message(2), message(1), message(4)] },
		]) {
			let reads = 0;
			const result = await refreshPretextDocumentWindow("n1", previous, {
				locateMessage,
				fetchPage: async () => (++reads === 1 ? page(1, 1, { hasNext: true }) : invalid),
			});
			expect(result).toBeUndefined();
			expect(reads).toBe(2);
		}
	});

	it("refreshes through the same detached end ID even if mutations move its seq", async () => {
		const window = {
			...previous,
			messages: [message(1), message(2)],
			newestLoadedSeq: 2,
			hasNext: true,
		};
		const refreshed = await refreshPretextDocumentWindow("n1", window, {
			locateMessage,
			fetchPage: async (_id, { afterSeq }) => {
				if (afterSeq === 0)
					return {
						...page(1, 2, { hasNext: true }),
						messages: [message(1), { ...message(2), id: "inserted" }],
					};
				expect(afterSeq).toBe(2);
				return {
					...page(3, 4),
					messages: [
						{ ...message(2), seq: 3 },
						{ ...message(5), parentMessageId: "m-2" },
						message(4),
					],
				};
			},
		});
		expect(refreshed?.messages.map((row) => row.id)).toEqual(["m-1", "inserted", "m-2", "m-5"]);
		expect(refreshed?.hasNext).toBe(true);
		expect(refreshed?.newestLoadedSeq).toBe(3);
	});

	it("charges unreported UTF-8 bytes exactly and accepts a complete window on the boundary", async () => {
		const first = page(1, 2, { hasNext: true });
		first.messages[0].contentText = "首行\n第二行";
		const remaining = 32 * 1024 * 1024 - new TextEncoder().encode(JSON.stringify(first)).byteLength;
		const result = await refreshPretextDocumentWindow("n1", previous, {
			locateMessage,
			fetchPage: async (_id, opts) => {
				if (opts.afterSeq === 0) return first;
				expect(opts.maxResponseBytes).toBe(remaining);
				opts.onResponseBytes?.(remaining);
				return page(3, 3);
			},
		});
		expect(result?.messages.map((row) => row.seq)).toEqual([1, 2, 3]);
	});

	it("still surfaces unrelated page failures", async () => {
		await expect(
			refreshPretextDocumentWindow("n1", previous, {
				locateMessage,
				fetchPage: async () => {
					throw Object.assign(new Error("forbidden"), { status: 403, data: { code: "FORBIDDEN" } });
				},
			}),
		).rejects.toThrow("forbidden");
	});
});

describe("firstScreenPageSizeForLod", () => {
	it("returns a large page for low LOD (folded rows need many, but measure cheap)", () => {
		expect(firstScreenPageSizeForLod(1)).toBe(100);
		expect(firstScreenPageSizeForLod(2)).toBe(100);
	});

	it("caps the page at high LOD (cards are tall + expensive to measure)", () => {
		expect(firstScreenPageSizeForLod(3)).toBe(40);
		expect(firstScreenPageSizeForLod(4)).toBe(40);
		expect(firstScreenPageSizeForLod(5)).toBe(40);
	});
});

describe("loadPretextDocumentOlder", () => {
	const base: PretextDocumentInput = {
		messages: [message(8), message(9)],
		messageVersion: 7,
		oldestLoadedSeq: 8,
		hasPrev: true,
	};

	it("prepends the older page using beforeSeq and advances the cursor", async () => {
		const requests: Array<{ beforeSeq?: number; messageVersion?: number }> = [];
		const next = await loadPretextDocumentOlder("n1", base, {
			pageSize: 50,
			fetchPage: async (_id, opts) => {
				requests.push({ beforeSeq: opts.beforeSeq, messageVersion: opts.messageVersion });
				return page(6, 7, { hasPrev: true }, {});
			},
		});
		// The version is deliberately NOT pinned (see below); only the cursor is sent.
		expect(requests).toEqual([{ beforeSeq: 8, messageVersion: undefined }]);
		expect(next.messages.map((item) => item.seq)).toEqual([6, 7, 8, 9]);
		expect(next.oldestLoadedSeq).toBe(6);
		expect(next.hasPrev).toBe(true);
	});

	// ── Version drift must not disable upward paging ────────────────────────────
	//
	// The loader used to pin `messageVersion` and throw when the server's differed.
	// The server bumps that version on every message insert AND on tool completion,
	// while a live lifecycle patch deliberately keeps the client's fixed (moving it
	// would invalidate every committed row's cached measurement). So after any tool
	// finished the two had drifted BY CONSTRUCTION, and the next upward scroll got a
	// 409 — which the coordinator turned into `status: "error"`, where loadOlder
	// early-returns forever. Older history silently stopped loading, with no visible
	// error because the already-loaded canvas kept rendering.
	it("pages older history even when the server version has moved on", async () => {
		const next = await loadPretextDocumentOlder("n1", base, {
			pageSize: 50,
			fetchPage: async (_id, opts) => {
				// A pinned stale version is exactly what produced the 409.
				expect(opts.messageVersion).toBeUndefined();
				return page(6, 7, { hasPrev: true }, { messageVersion: 12 });
			},
		});
		expect(next.messages.map((item) => item.seq)).toEqual([6, 7, 8, 9]);
		// The LOADED version is kept: it is the measurement-cache generation for the
		// rows already on screen. Adopting the server's newer one here would discard
		// the whole window's cached heights on every upward page.
		expect(next.messageVersion).toBe(7);
	});

	it("closes the upward window when the server returns no older rows", async () => {
		const next = await loadPretextDocumentOlder("n1", base, {
			fetchPage: async () => ({
				messages: [],
				minSeq: null,
				maxSeq: null,
				hasNext: true,
				hasPrev: false,
				messageVersion: 7,
			}),
		});
		expect(next.messages.map((item) => item.seq)).toEqual([8, 9]);
		expect(next.hasPrev).toBe(false);
	});

	it("no-ops when there is nothing older to load", async () => {
		let called = false;
		const next = await loadPretextDocumentOlder(
			"n1",
			{ ...base, hasPrev: false },
			{
				fetchPage: async () => {
					called = true;
					return page(6, 7, {});
				},
			},
		);
		expect(called).toBe(false);
		expect(next.hasPrev).toBe(false);
		expect(next.messages.map((item) => item.seq)).toEqual([8, 9]);
	});

	it("keeps the loaded version when an older page has a newer version", async () => {
		const result = await loadPretextDocumentOlder("n1", base, {
			fetchPage: async () => page(6, 7, { hasPrev: true }, { messageVersion: 8 }),
		});
		expect(result.messageVersion).toBe(base.messageVersion);
		expect(result.messages.map((item) => item.seq)).toEqual([6, 7, 8, 9]);
	});

	it("rejects an older page that overlaps the loaded window", async () => {
		await expect(
			loadPretextDocumentOlder("n1", base, {
				// maxSeq 8 is not strictly older than oldestLoadedSeq 8.
				fetchPage: async () => page(7, 8, { hasPrev: true }, {}),
			}),
		).rejects.toThrow("overlap");
	});

	it("fails closed when the loaded window exceeds the safety limit", async () => {
		await expect(
			loadPretextDocumentOlder("n1", base, {
				maxMessages: 3,
				fetchPage: async () => page(4, 7, { hasPrev: true }, {}),
			}),
		).rejects.toThrow("exact-layout limit");
	});
});

describe("loadPretextDocumentAround & loadPretextDocumentNewer", () => {
	it("loads a single target-centered window with both hasPrev and hasNext", async () => {
		const calls: Array<{ aroundSeq?: number; limit: number }> = [];
		const result = await loadPretextDocumentAround("n1", 20, {
			firstScreenPageSize: 40,
			fetchPage: async (_id, opts) => {
				calls.push({ aroundSeq: opts.aroundSeq, limit: opts.limit });
				return page(10, 49, { hasPrev: true, hasNext: true }, { messageVersion: 9 });
			},
		});
		expect(calls).toEqual([{ aroundSeq: 20, limit: 40 }]);
		expect(result.oldestLoadedSeq).toBe(10);
		expect(result.newestLoadedSeq).toBe(49);
		expect(result.hasPrev).toBe(true);
		expect(result.hasNext).toBe(true);
		expect(result.messageVersion).toBe(9);
	});

	it("follows both cursors from a target-only page until the flags, not row counts, stop it", async () => {
		const requests: number[] = [];
		const fetchPage: PretextDocumentFetchPage = async (_id, opts) => {
			expect(opts.maxResponseBytes).toBe(8 * 1024 * 1024);
			const seq =
				opts.aroundSeq ?? (opts.beforeSeq != null ? opts.beforeSeq - 2 : Number(opts.afterSeq) + 2);
			requests.push(seq);
			return page(seq, seq, { hasPrev: seq > 0, hasNext: seq < 8 }, { messageVersion: 12 });
		};
		let window = await loadPretextDocumentAround("n1", 4, { fetchPage });
		for (let i = 0; i < 3; i++) {
			window = await loadPretextDocumentOlder("n1", window, { fetchPage });
			window = await loadPretextDocumentNewer("n1", window, { fetchPage });
		}
		expect(requests).toEqual([4, 2, 6, 0, 8]);
		expect(window.messages.map((row) => row.seq)).toEqual([0, 2, 4, 6, 8]);
		expect(window).toMatchObject({
			hasPrev: false,
			hasNext: false,
			oldestLoadedSeq: 0,
			newestLoadedSeq: 8,
		});
	});

	it("never accepts a range merely bracketing an absent jump target", async () => {
		await expect(
			loadPretextDocumentAround("n1", 20, {
				fetchPage: async () => ({
					...page(19, 21, { hasNext: true }),
					messages: [message(19), { ...message(20), parentMessageId: "m-19" }, message(21)],
				}),
			}),
		).rejects.toThrow("target");
	});

	for (const direction of ["older", "newer"] as const) {
		it(`does not latch ${direction} paging off or advance using metadata alone`, async () => {
			const load = direction === "older" ? loadPretextDocumentOlder : loadPretextDocumentNewer;
			const base = await loadPretextDocumentAround("n1", 4, {
				fetchPage: async () => page(4, 4, { hasNext: true, hasPrev: true }),
			});
			const seq = direction === "older" ? 2 : 6;
			const edge = page(seq, seq, { hasNext: true, hasPrev: true });
			for (const invalid of [
				{ ...edge, messages: [], minSeq: null, maxSeq: null },
				{ ...edge, messages: [message(4)] },
				{ ...edge, messages: [{ ...message(seq), id: "m-4" }] },
				{ ...edge, messages: [{ ...message(seq), parentMessageId: "m-4" }] },
				{ ...edge, messageVersion: -1 },
			]) {
				await expect(load("n1", base, { fetchPage: async () => invalid })).rejects.toThrow();
			}
			expect(base.messages.map((row) => row.seq)).toEqual([4]);
			expect(base).toMatchObject({ hasNext: true, hasPrev: true });
		});
	}

	it("appends a strictly newer page and keeps messageVersion fixed", async () => {
		const detached: PretextDocumentInput = {
			messages: [message(10), message(11)],
			messageVersion: 9,
			oldestLoadedSeq: 10,
			newestLoadedSeq: 11,
			hasPrev: true,
			hasNext: true,
		};
		const calls: Array<{ afterSeq?: number; limit: number }> = [];
		const next = await loadPretextDocumentNewer("n1", detached, {
			pageSize: 20,
			fetchPage: async (_id, opts) => {
				calls.push({ afterSeq: opts.afterSeq, limit: opts.limit });
				return page(12, 14, { hasPrev: true, hasNext: false }, { messageVersion: 12 });
			},
		});
		expect(calls).toEqual([{ afterSeq: 11, limit: 20 }]);
		expect(next.messages.map((item) => item.seq)).toEqual([10, 11, 12, 13, 14]);
		expect(next.oldestLoadedSeq).toBe(10);
		expect(next.newestLoadedSeq).toBe(14);
		expect(next.hasNext).toBe(false);
		expect(next.messageVersion).toBe(9);
	});

	it("rejects a newer page that overlaps the loaded window", async () => {
		const detached: PretextDocumentInput = {
			messages: [message(10), message(11)],
			messageVersion: 9,
			oldestLoadedSeq: 10,
			newestLoadedSeq: 11,
			hasPrev: false,
			hasNext: true,
		};
		await expect(
			loadPretextDocumentNewer("n1", detached, {
				fetchPage: async () => page(11, 13, { hasNext: true }),
			}),
		).rejects.toThrow("overlap");
	});

	it("stops refreshPretextDocumentWindow at the detached window end instead of walking to tail", async () => {
		const detached: PretextDocumentInput = {
			messages: [message(10), message(11), message(12)],
			messageVersion: 9,
			oldestLoadedSeq: 10,
			newestLoadedSeq: 12,
			hasPrev: true,
			hasNext: true,
		};
		let pageFetches = 0;
		const refreshed = await refreshPretextDocumentWindow("n1", detached, {
			locateMessage: async () => ({ seq: 10 }),
			fetchPage: async () => {
				pageFetches++;
				return page(10, 12, { hasPrev: true, hasNext: true }, { messageVersion: 10 });
			},
		});
		expect(pageFetches).toBe(1);
		expect(refreshed?.hasNext).toBe(true);
		expect(refreshed?.newestLoadedSeq).toBe(12);
	});
});

describe("loadPretextDocument (full fallback)", () => {
	it("collects all transport pages before returning exact-layout input", async () => {
		const requests: Array<{ afterSeq?: number; limit: number; messageVersion?: number }> = [];
		const result = await loadPretextDocument("n1", {
			pageSize: 20,
			fetchPage: async (_id, opts) => {
				requests.push({
					afterSeq: opts.afterSeq,
					limit: opts.limit,
					messageVersion: opts.messageVersion,
				});
				return opts.afterSeq != null && opts.afterSeq < 0
					? page(0, 2, { hasNext: true }, {})
					: page((opts.afterSeq ?? 0) + 1, 4, {}, {});
			},
		});
		expect(requests).toEqual([
			{ afterSeq: -1, limit: 20, messageVersion: undefined },
			{ afterSeq: 2, limit: 20, messageVersion: 7 },
		]);
		expect(result.messages.map((item) => item.seq)).toEqual([0, 1, 2, 3, 4]);
		expect(result.messageVersion).toBe(7);
		expect(result.hasPrev).toBe(false);
	});

	it("rejects pages from a newer document version instead of mixing snapshots", async () => {
		await expect(
			loadPretextDocument("n1", {
				fetchPage: async (_id, opts) =>
					(opts.afterSeq ?? -1) < 0
						? page(0, 1, { hasNext: true }, { messageVersion: 7 })
						: page(2, 3, {}, { messageVersion: 8 }),
			}),
		).rejects.toThrow("changed during pagination");
	});

	it("rejects overlapping pages instead of silently duplicating scroll items", async () => {
		await expect(
			loadPretextDocument("n1", {
				fetchPage: async (_id, opts) =>
					(opts.afterSeq ?? -1) < 0 ? page(0, 2, { hasNext: true }) : page(2, 4, {}),
			}),
		).rejects.toThrow("overlap");
	});

	it("fails closed when exact input exceeds the configured safety limit", async () => {
		await expect(
			loadPretextDocument("n1", {
				maxMessages: 2,
				fetchPage: async () => page(0, 2, {}),
			}),
		).rejects.toThrow("exact-layout limit");
	});
});
