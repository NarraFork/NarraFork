import { beforeAll, describe, expect, test } from "bun:test";
import type { PretextDocumentPageResult, TreeMessage } from "@frontend/lib/api/types";
import { rowWithElements } from "@shared/narrator-blocks/message-blocks";
import type { NarratorWindowManifest } from "@shared/narrator-window";
import { installCanvasStub } from "./measure/test-canvas-stub";
import type { PretextDocumentLoadOptions } from "./pretext-document-loader";
import { PretextLayoutCoordinator } from "./pretext-layout-coordinator";
import { RECENT_READ_MAX_AGE_MS, RecentHistoryReads } from "./recent-history-reads";

beforeAll(() => {
	installCanvasStub();
});

function row(
	id: string,
	seq: number,
	elements: Record<string, unknown>[],
	extra: Partial<TreeMessage> = {},
): TreeMessage {
	const split = rowWithElements(
		{
			id,
			seq,
			narratorId: "n",
			role: "assistant",
			bodyRevision: 1,
			stateRevision: 0,
			parentToolUseId: null,
			createdAt: "2026-01-01",
			toolCalls: [],
			contentText: null,
			...extra,
		},
		elements,
	) as unknown as TreeMessage;
	return {
		...split,
		blocks: split.blocks.map((block) => ({ ...block, phase: "done", named: true })),
	};
}
const call = (id: string, extra: Record<string, unknown> = {}) => ({
	type: "tool_use",
	id,
	name: "Bash",
	tcId: `ledger-${id}`,
	executionAttempt: 1,
	status: "success",
	input: { command: id },
	...extra,
});
const tool = (id: string, seq: number, extra: Record<string, unknown> = {}) =>
	row(id, seq, [call(id, extra)]);
const pageOf = (messages: TreeMessage[]) => ({ messages }) as PretextDocumentPageResult;

describe("which rows count as just read", () => {
	const isCurrent = (message: TreeMessage) => {
		const reads = new RecentHistoryReads(() => 0);
		reads.remember(pageOf([message]), reads.start());
		return reads.isCurrent(message);
	};
	test("finished calls, text and reasoning do", () => {
		expect(isCurrent(tool("A", 0))).toBe(true);
		expect(isCurrent(tool("A", 0, { status: "cancelled" }))).toBe(true);
		expect(
			isCurrent(
				row("A", 0, [{ type: "reasoning", text: "a" }, { type: "text", text: "b" }, call("t")]),
			),
		).toBe(true);
	});
	test("anything that can move without the message's revision does not", () => {
		for (const [why, message] of [
			["still running", tool("A", 0, { status: "running" })],
			["waiting for approval", tool("A", 0, { status: "pending" })],
			["no ledger row yet", tool("A", 0, { tcId: undefined })],
			["shows another session", tool("A", 0, { name: "Agent" })],
			["shows another session's activity", tool("A", 0, { _subagentActivity: {} })],
			["shows a delivery", tool("A", 0, { _sendDeliveryTargets: [] })],
			["one of two calls runs", row("A", 0, [call("x"), call("y", { status: "running" })])],
			["unknown element", row("A", 0, [{ type: "ask_in_passing" }])],
			["queued message", row("A", 0, [{ type: "text", text: "a" }], { deliveryId: "d" })],
			["placeholder", row("A", 0, [{ type: "text", text: "a" }], { historyFallback: {} as never })],
			["empty", row("A", 0, [])],
		] as const)
			expect([why, isCurrent(message)]).toEqual([why, false]);
		const open = tool("A", 0);
		expect(isCurrent({ ...open, blocks: [{ ...open.blocks[0], phase: "open" }] })).toBe(false);
	});
	test("only the object that was read, until an event names it, it ages or the socket breaks", () => {
		let now = 0;
		const reads = new RecentHistoryReads(() => now);
		const a = tool("A", 0),
			b = tool("B", 1);
		const startedAt = reads.start();
		now = 10;
		// The event arrived while the page was on its way: the page may predate it.
		reads.changed(["A"]);
		now = 20;
		reads.remember(pageOf([a, b]), startedAt);
		expect([reads.isCurrent(a), reads.isCurrent(b)]).toEqual([false, true]);
		expect(reads.isCurrent({ ...b })).toBe(false);
		now = 30;
		reads.remember(pageOf([a]), reads.start());
		expect(reads.isCurrent(a)).toBe(true);
		now = RECENT_READ_MAX_AGE_MS + 1;
		expect([reads.isCurrent(a), reads.isCurrent(b)]).toEqual([true, false]);
		// A page already on its way when the proof was dropped cannot bring it back.
		const late = reads.start();
		reads.forget();
		expect(reads.isCurrent(a)).toBe(false);
		reads.remember(pageOf([a]), late);
		expect(reads.isCurrent(a)).toBe(false);
		reads.remember(pageOf([a]), reads.start());
		expect(reads.isCurrent(a)).toBe(true);
	});
});

describe("a repeated history check", () => {
	const view = () => ({ scrollTop: 0, viewportHeight: 720, pinnedToBottom: false });
	const layout = { lod: 2 as const, contentWidth: 820, widthBucket: "820", viewportHeight: 720 };

	/** A server holding `rows`, and the ids of every row body it sent. */
	function server(rows: TreeMessage[]) {
		const sent: string[] = [];
		const state = { rows, beforePage: async () => {} };
		const source: PretextDocumentLoadOptions = {
			pageSize: 2,
			fetchPage: async (_, opts) => {
				const after = opts.afterSeq ?? -1;
				const left = state.rows.filter((message) => (message.seq as number) > after);
				const messages = opts.afterSeq == null ? left : left.slice(0, opts.limit);
				if (opts.afterSeq != null) sent.push(...messages.map((message) => message.id));
				await state.beforePage();
				return {
					messages,
					minSeq: messages[0]?.seq ?? null,
					maxSeq: messages.at(-1)?.seq ?? null,
					hasPrev: false,
					hasNext: messages.length < left.length,
					messageVersion: 1,
				};
			},
			fetchManifest: async (_, opts): Promise<NarratorWindowManifest> => {
				const inside = state.rows.filter(
					({ seq }) =>
						(seq as number) > opts.afterSeq &&
						(seq as number) <= (opts.throughSeq ?? Number.POSITIVE_INFINITY),
				);
				return {
					kind: "narrator-window",
					throughSeq: opts.throughSeq ?? inside.at(-1)?.seq ?? -1,
					hasNext: false,
					messageVersion: 1,
					rows: inside.map((message) => ({
						id: message.id,
						seq: message.seq as number,
						bodyRevision: message.bodyRevision as number,
						stateRevision: message.stateRevision as number,
						reusable: false,
					})),
				};
			},
			locateMessage: async (_, id) => ({
				seq: state.rows.find((message) => message.id === id)?.seq ?? 0,
			}),
		};
		return { state, source, sent };
	}
	const copies = (rows: TreeMessage[]) => rows.map((message) => ({ ...message }));
	async function open(name: string, rows: TreeMessage[]) {
		const host = server(rows);
		const co = new PretextLayoutCoordinator();
		await co.load(name, layout, host.source);
		// Every read answers with new objects, as parsed JSON does.
		const fetchPage = host.source.fetchPage as NonNullable<typeof host.source.fetchPage>;
		host.source.fetchPage = async (...args) => {
			const page = await fetchPage(...args);
			return { ...page, messages: copies(page.messages) };
		};
		return { ...host, co };
	}
	const shown = (co: PretextLayoutCoordinator) => co.getSnapshot().input?.messages ?? [];
	const status = (message?: TreeMessage) =>
		(message?.blocks[0].elements[0] as { status?: string } | undefined)?.status;
	async function until(done: () => boolean) {
		for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(5);
		expect(done()).toBe(true);
	}
	const five = () => ["A", "B", "C", "D", "E"].map((id, seq) => tool(id, seq));

	test("a message arriving mid-check does not download the window twice", async () => {
		const { co, state, sent } = await open("raced", five());
		let raced = false;
		state.beforePage = async () => {
			if (raced) return;
			raced = true;
			state.rows = [...state.rows, tool("F", 5)];
			co.upsertMessage(state.rows[5], view);
		};
		try {
			expect(await co.historyRecovery("ready", view)).toBe(true);
			expect(sent).toEqual(["A", "B", "C", "D", "E"]);
			sent.length = 0;
			await until(() => shown(co).length === 6);
			// The old last row and the new one; the rest was read a moment ago.
			expect(sent).toEqual(["E", "F"]);
		} finally {
			co.cancel();
		}
	});

	test("a call that changed mid-check is read again, though its message's revision never moved", async () => {
		const { co, state, sent } = await open("ledger", five());
		let pages = 0;
		state.beforePage = async () => {
			// B was already in the first page when its retry was announced.
			if (++pages !== 2) return;
			state.rows = state.rows.map((message) =>
				message.id === "B" ? tool("B", 1, { status: "failed" }) : message,
			);
			co.upsertMessage(state.rows[1], view);
		};
		try {
			await co.historyRecovery("ready", view);
			sent.length = 0;
			await until(() => status(shown(co)[1]) === "failed");
			expect(sent).toContain("B");
			expect(sent).not.toContain("D");
		} finally {
			co.cancel();
		}
	});

	test("a change that could not be placed on a row voids the page still on its way", async () => {
		const { co, state, sent } = await open("unplaced", five());
		let pages = 0;
		state.beforePage = async () => {
			if (++pages === 2) void co.historyRecovery("check", view);
		};
		try {
			await co.historyRecovery("ready", view);
			await until(() => sent.filter((id) => id === "E").length === 2);
			// C and D were in the voided page, A and B in the one before it.
			for (const id of ["A", "B", "C", "D"])
				expect([id, sent.filter((each) => each === id).length]).toEqual([id, 2]);
		} finally {
			co.cancel();
		}
	});

	test("a live patch during the check outdates the row the check brings back", async () => {
		const { co, state, sent } = await open("patched", five());
		let pages = 0;
		state.beforePage = async () => {
			if (++pages !== 2) return;
			state.rows = state.rows.map((message) =>
				message.id === "A" ? tool("A", 0, { status: "failed" }) : message,
			);
			co.applyLivePatch(
				(messages) => ({
					messages: messages.map((message, index) => (index === 0 ? state.rows[0] : message)),
					changed: true,
				}),
				view,
			);
		};
		try {
			await co.historyRecovery("ready", view);
			sent.length = 0;
			await co.historyRecovery("recheck", view);
			expect(sent).toContain("A");
			expect(status(shown(co)[0])).toBe("failed");
		} finally {
			co.cancel();
		}
	});

	test("a routine recheck reads only what is new; a revision that moved is read as well", async () => {
		const { co, state, sent } = await open("focus", five());
		try {
			await co.historyRecovery("ready", view);
			sent.length = 0;
			await co.historyRecovery("recheck", view);
			expect(sent).toEqual(["E"]);
			sent.length = 0;
			// Its event was lost: only the manifest shows the change.
			state.rows = state.rows.map((message) =>
				message.id === "B"
					? { ...tool("B", 1, { input: { command: "edited" } }), bodyRevision: 2 }
					: message,
			);
			await co.historyRecovery("recheck", view);
			expect(sent).toContain("B");
			expect(sent).not.toContain("A");
			expect(shown(co)[1].bodyRevision).toBe(2);
		} finally {
			co.cancel();
		}
	});

	test("a new subscription, lost frames or an unplaced change read everything again", async () => {
		const { co, sent } = await open("distrust", five());
		const everything = ["A", "B", "C", "D", "E"];
		try {
			await co.historyRecovery("ready", view);
			for (const phases of [["ready"], ["check"], ["begin", "ready"]] as const) {
				sent.length = 0;
				for (const phase of phases) await co.historyRecovery(phase, view);
				expect([phases, sent]).toEqual([phases, everything]);
			}
		} finally {
			co.cancel();
		}
	});

	test("a reused row that changes before the closing manifest is fixed next, not a failed check", async () => {
		const { co, state, source, sent } = await open("late", five());
		try {
			await co.historyRecovery("ready", view);
			const manifest = source.fetchManifest as NonNullable<typeof source.fetchManifest>;
			let calls = 0;
			source.fetchManifest = async (...args) => {
				if (++calls === 2)
					state.rows = state.rows.map((message) =>
						message.id === "B" ? { ...message, bodyRevision: 2 } : message,
					);
				return manifest(...args);
			};
			sent.length = 0;
			expect(await co.historyRecovery("recheck", view)).toBe(true);
			expect(sent).toEqual(["E"]);
			await until(() => shown(co)[1].bodyRevision === 2);
		} finally {
			co.cancel();
		}
	});
});
