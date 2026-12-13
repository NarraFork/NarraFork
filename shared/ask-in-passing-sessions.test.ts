import { describe, expect, test } from "bun:test";
import {
	type AskInPassingSession,
	askInPassingSessionSortTime,
	emptyAskInPassingSessions,
	filterAskInPassingSessions,
	matchesAskInPassingQuery,
} from "./ask-in-passing-sessions";

const session = (overrides: Partial<AskInPassingSession> = {}): AskInPassingSession => ({
	id: "a1b2c3d4-0000-0000-0000-000000000000",
	title: null,
	status: "idle",
	substatus: [],
	parentNarratorId: "parent",
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-02T00:00:00.000Z",
	traits: ["ask-in-passing"],
	permissionMode: "readOnly",
	canWrite: true,
	...overrides,
});

describe("ask-in-passing session search", () => {
	const sessions = [
		session({ id: "aaaa1111-live", title: "Why does the queue retry?" }),
		session({ id: "bbbb2222-live", title: "Check the migration order" }),
		session({ id: "cccc3333-live", title: null }),
	];

	test("an empty query keeps every row in order", () => {
		expect(filterAskInPassingSessions(sessions, "   ")).toEqual(sessions);
	});

	test("every term must match the title or the visible id prefix", () => {
		expect(filterAskInPassingSessions(sessions, "QUEUE")).toEqual([sessions[0]]);
		// Multi-word, order-independent, like the task list's search.
		expect(filterAskInPassingSessions(sessions, "retry queue")).toEqual([sessions[0]]);
		expect(filterAskInPassingSessions(sessions, "queue migration")).toEqual([]);
	});

	test("a titled-less row is findable by the id prefix it displays", () => {
		expect(filterAskInPassingSessions(sessions, "cccc")).toEqual([sessions[2]]);
		expect(filterAskInPassingSessions(sessions, "#cccc3333")).toEqual([sessions[2]]);
		// A prefix, not a substring: a search should not surface rows whose id merely
		// happens to contain the text.
		expect(filterAskInPassingSessions(sessions, "3333")).toEqual([]);
	});

	test("matching is shared by both entry points", () => {
		expect(matchesAskInPassingQuery(sessions[1], ["migration"])).toBe(true);
		expect(matchesAskInPassingQuery(sessions[1], ["migration", "zzz"])).toBe(false);
		expect(matchesAskInPassingQuery(session({ title: null }), ["parent"])).toBe(false);
	});
});

describe("ask-in-passing session sort time", () => {
	test("the last write wins, falling back to createdAt", () => {
		expect(
			askInPassingSessionSortTime({
				updatedAt: "2026-03-01T00:00:00.000Z",
				createdAt: "2026-01-01T00:00:00.000Z",
			}),
		).toBe("2026-03-01T00:00:00.000Z");
		expect(
			askInPassingSessionSortTime({ updatedAt: "", createdAt: "2026-01-01T00:00:00.000Z" }),
		).toBe("2026-01-01T00:00:00.000Z");
	});

	test("an edit re-dates the row, which is the intended contract", () => {
		// Archiving writes `updatedAt`, and so does renaming an archived question —
		// there is no dedicated archive timestamp. The finished list therefore orders
		// by recency of ACTIVITY, not by a reconstructed completion event, and the
		// reader who just renamed a row finds it where their own action put it.
		const archived = {
			updatedAt: "2026-03-01T00:00:00.000Z",
			createdAt: "2026-01-01T00:00:00.000Z",
		};
		expect(askInPassingSessionSortTime(archived)).toBe("2026-03-01T00:00:00.000Z");
		expect(
			askInPassingSessionSortTime({ ...archived, updatedAt: "2026-04-01T00:00:00.000Z" }),
		).toBe("2026-04-01T00:00:00.000Z");
	});
});

test("the empty response is safe to share", () => {
	const empty = emptyAskInPassingSessions();
	expect(empty).toEqual({
		active: [],
		archived: [],
		activeTruncated: false,
		archivedTruncated: false,
	});
	// A fresh object each time: callers own what they receive.
	empty.active.push(session());
	expect(emptyAskInPassingSessions().active).toEqual([]);
});
