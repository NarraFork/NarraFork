import { describe, expect, it } from "bun:test";
import { messageBody, rowWithElements } from "@shared/narrator-blocks/message-blocks";
import {
	type AppendCandidate,
	appendLoadedMessage,
	mergeCatchUpWindow,
	resolveMessageAppend,
	upsertLoadedMessage,
} from "./vlist-message-append";

/** A row; a body in `extra` is split again as this row's, as the server would. */
function msg(id: string, seq: number, extra: Partial<AppendCandidate> = {}): AppendCandidate {
	const { blocks, ...rest } = extra;
	return rowWithElements(
		{
			id,
			seq,
			role: "assistant",
			parentToolUseId: null,
			...rest,
		},
		blocks ? messageBody({ blocks }) : [{ type: "text", text: "hello" }],
	);
}

const loaded = [msg("m1", 1), msg("m2", 2), msg("m3", 3)];

function decide(message: AppendCandidate) {
	return resolveMessageAppend({ message, loaded });
}

describe("resolveMessageAppend — what may extend the loaded window", () => {
	it("appends a message newer than the loaded tail", () => {
		expect(decide(msg("m4", 4))).toEqual({ append: true });
	});

	it("appends a user message the same way (a turn starts with one)", () => {
		expect(decide(msg("m4", 4, { role: "user" }))).toEqual({ append: true });
	});

	it("rejects a duplicate broadcast (catch-up replays the same message)", () => {
		expect(decide(msg("m2", 2))).toEqual({ append: false, reason: "duplicate" });
	});

	it("rejects a message that would land inside the loaded window", () => {
		// Only the server can place a mid-window row: every following seq shifts.
		expect(decide(msg("m-mid", 2.5))).toEqual({ append: false, reason: "not-tail" });
		expect(decide(msg("m-old", 0))).toEqual({ append: false, reason: "not-tail" });
	});

	it("rejects a message with no seq (position unknown)", () => {
		expect(decide({ id: "x", role: "assistant", parentToolUseId: null })).toEqual({
			append: false,
			reason: "no-seq",
		});
	});

	it("rejects a message with no usable id (cannot de-duplicate)", () => {
		expect(decide(msg("", 9))).toEqual({ append: false, reason: "no-id" });
	});

	it("rejects a child message on every page, a subagent's own included", () => {
		const child = msg("c1", 9, { parentToolUseId: "tool-1" });
		expect(decide(child)).toEqual({ append: false, reason: "child-message" });
		// A subagent's own page receives its own messages with the pointer stripped; a
		// tagged one reaching it was written by a subagent it launched (nested).
		expect(decide(msg("c1", 9, { parentToolUseId: null }))).toEqual({ append: true });
	});

	it("rejects structural inserts that restructure the document", () => {
		// These land mid-history and shift every following seq, so the window must be
		// rebuilt from the server rather than extended locally.
		for (const type of ["ask_in_passing", "context_cleared"]) {
			expect(decide(msg(`s-${type}`, 9, rowWithElements({}, [{ type }])))).toEqual({
				append: false,
				reason: "structural",
			});
		}
	});

	it("appends a compact marker that lands at the tail", () => {
		// A tail compact marker EXTENDS the window like any other row: the "history
		// before me is compacted away" meaning belongs to the server's next load, not
		// to a reader's already-loaded window. Declining it here used to defer the
		// marker behind the reload gate until the reader scrolled back to the bottom.
		expect(
			decide(msg("c-tail", 9, rowWithElements({}, [{ type: "compact", status: "compacting" }]))),
		).toEqual({ append: true });
	});

	it("still declines a compact marker that lands mid-window (the insert path's job)", () => {
		// A segment compact marker is persisted at the seq of the FIRST message it
		// compresses, so it is never newer than the loaded tail while that segment is
		// loaded. The caller routes this to the in-place insert, not the reload.
		expect(
			decide(
				msg("c-mid", 2, rowWithElements({}, [{ type: "segment_compact", status: "compacting" }])),
			),
		).toEqual({ append: false, reason: "not-tail" });
		expect(
			decide(msg("c-mid", 2, rowWithElements({}, [{ type: "compact", status: "compacting" }]))),
		).toEqual({ append: false, reason: "not-tail" });
	});

	it("still appends a normal message that merely contains a tool_use block", () => {
		expect(
			decide(msg("m4", 4, rowWithElements({}, [{ type: "tool_use", id: "t1", name: "Bash" }]))),
		).toEqual({ append: true });
	});

	it("appends into an empty window", () => {
		expect(resolveMessageAppend({ message: msg("m1", 1), loaded: [] })).toEqual({
			append: true,
		});
	});

	it("tolerates loaded rows without a seq when finding the tail", () => {
		const messy = [msg("a", 1), { id: "b", role: "assistant", parentToolUseId: null }, msg("c", 5)];
		expect(resolveMessageAppend({ message: msg("d", 6), loaded: messy })).toEqual({ append: true });
		expect(resolveMessageAppend({ message: msg("d", 4), loaded: messy })).toEqual({
			append: false,
			reason: "not-tail",
		});
	});
});

describe("upsertLoadedMessage", () => {
	it("clears a display-only fallback on a real same-id replacement", () => {
		const stub = { ...msg("m1", 1, { blocks: [] }), historyFallback: { reason: "budget" } };
		const result = upsertLoadedMessage<AppendCandidate>([stub], msg("m1", 1));
		expect(Reflect.get(result.messages[0], "historyFallback")).toBeUndefined();
		expect(messageBody(result.messages[0])).toEqual([{ type: "text", text: "hello" }]);
	});

	it("does not substitute an unverified WS body for a bounded fallback", () => {
		const stub = msg("m1", 1, {
			blocks: [],
			historyFallback: { bodyRevision: 7, stateRevision: 2 },
		});
		for (const revision of [6, 7, 8, undefined]) {
			const result = upsertLoadedMessage(
				[stub],
				msg("m1", 1, { bodyRevision: revision, stateRevision: 2 }),
			);
			expect(result.messages[0]).toBe(stub);
			expect(result.reason).toBe(revision != null && revision <= 7 ? "duplicate" : "structural");
		}
		expect(upsertLoadedMessage([msg("m1", 1)], stub).messages[0]).toBe(stub);
	});

	it("replaces a same-id row so delivery state is not dropped", () => {
		const next = msg("m2", 2, { deliveryState: "materialized" });
		const result = upsertLoadedMessage(loaded, next);
		expect(result.changed).toBe(true);
		expect(result.appended).toBe(false);
		expect(result.messages).toHaveLength(3);
		expect(result.messages[1]).toMatchObject(next);
		expect(result.messages[1]).not.toBe(loaded[1]);
	});

	it("does not add a second row when a catch-up payload repeats id + seq", () => {
		const result = upsertLoadedMessage(loaded, msg("m2", 2));
		expect(result.messages).toHaveLength(3);
		expect(result.changed).toBe(true);
		expect(result.messages.filter((entry) => entry.id === "m2")).toHaveLength(1);
	});

	it("appends a new tail row and rejects a conflicting occupied seq", () => {
		expect(upsertLoadedMessage(loaded, msg("m4", 4)).appended).toBe(true);
		const conflict = upsertLoadedMessage(loaded, msg("other", 2));
		expect(conflict.changed).toBe(false);
		expect(conflict.reason).toBe("duplicate");
	});
});

describe("mergeCatchUpWindow", () => {
	it("preserves a nested tree but never promotes a nested seq to the conversation cursor", () => {
		const nested = msg("child", 300, { parentMessageId: "m4", parentToolUseId: "t4" });
		const result = mergeCatchUpWindow(loaded, [msg("m4", 4), nested]);
		expect(result?.newestLoadedSeq).toBe(4);
		expect(result?.messages.map((item) => item.id)).toEqual(["m1", "m2", "m3", "m4", "child"]);
		expect(mergeCatchUpWindow(loaded, [nested])).toBeNull();
		expect(mergeCatchUpWindow(loaded, [msg("later", 4), msg("earlier", 3)])).toBeNull();
		expect(mergeCatchUpWindow(loaded, [msg("m1", 1), msg("m1", 2)])).toBeNull();
		expect(loaded).toHaveLength(3);
	});
});

describe("appendLoadedMessage", () => {
	it("returns a new array with the message appended", () => {
		const result = appendLoadedMessage(loaded, msg("m4", 4));
		expect(result.appended).toBe(true);
		expect(result.messages.map((entry) => entry.id)).toEqual(["m1", "m2", "m3", "m4"]);
	});

	it("returns the SAME array identity when it must not append", () => {
		// Identity is the caller's signal to skip the rebuild entirely.
		const result = appendLoadedMessage(loaded, msg("m2", 2));
		expect(result.appended).toBe(false);
		expect(result.reason).toBe("duplicate");
		expect(result.messages).toBe(loaded);
	});
});
