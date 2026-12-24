import { beforeAll, describe, expect, test } from "bun:test";
import type { PretextDocumentPageResult, TreeMessage } from "@frontend/lib/api/types";
import { messageBody, rowWithElements } from "@shared/narrator-blocks/message-blocks";
import {
	type NarratorWindowManifest,
	WINDOW_USAGE_FIELDS,
	windowDisplayKey,
} from "@shared/narrator-window";
import { type MeasuredCollapsibleTrace, traceMetrics } from "./measure/measure-tool-run";
import { installCanvasStub } from "./measure/test-canvas-stub";
import { peekCachedPretextDocument } from "./pretext-document-cache";
import {
	loadPretextDocumentTail,
	type PretextDocumentLoadOptions,
	refreshPretextDocumentWindow,
} from "./pretext-document-loader";
import { PretextLayoutCoordinator } from "./pretext-layout-coordinator";
import { resolveTextExpansionPreference } from "./segment-adapter";
import { computeToolRunFrames } from "./vlist-exact-layout";
import {
	createVListInteractionState,
	isVListTextExpanded,
	resetVListInteractionStateForLod,
	setVListTextExpanded,
} from "./vlist-interaction-state";
import { patchToolCallFields, patchToolLiveOutput } from "./vlist-live-patch";

beforeAll(() => {
	installCanvasStub();
});
const view = () => ({ scrollTop: 0, viewportHeight: 720, pinnedToBottom: false });
const options = { lod: 5 as const, contentWidth: 820, widthBucket: "820", viewportHeight: 720 };
function text(id: string, seq: number, value = id): TreeMessage {
	const row = rowWithElements(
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
			contentText: value,
			bodyFormat: 2,
			turnId: null,
			turnUsageJson: null,
			model: null,
			provider: null,
			costStatus: null,
			meterUnit: null,
			...Object.fromEntries(WINDOW_USAGE_FIELDS.map((key) => [key, null])),
		},
		[{ type: "text", text: value, completed: true }],
	) as unknown as TreeMessage;
	return {
		...row,
		blocks: [{ ...row.blocks[0], id: `block-${id}`, kind: "output", phase: "done", named: true }],
	};
}
function tool(id: string, seq: number, status = "success", attempt = 1): TreeMessage {
	return rowWithElements(text(id, seq), [
		{
			type: "tool_use",
			name: "Bash",
			id,
			tcId: `ledger-${id}-${attempt}`,
			executionAttempt: attempt,
			status,
			inputJson: { command: id },
		},
	]) as TreeMessage;
}
function page(messages: TreeMessage[], messageVersion = 1): PretextDocumentPageResult {
	return {
		messages,
		minSeq: messages[0]?.seq ?? null,
		maxSeq: messages.findLast((m) => !m.parentMessageId)?.seq ?? null,
		hasPrev: false,
		hasNext: false,
		messageVersion,
	};
}
function manifest(
	messages: TreeMessage[],
	throughSeq = messages.at(-1)?.seq ?? -1,
): NarratorWindowManifest {
	return {
		kind: "narrator-window",
		throughSeq,
		hasNext: false,
		messageVersion: 1,
		rows: messages.map((m) => ({
			id: m.id,
			seq: m.seq as number,
			bodyRevision: 1,
			stateRevision: 0,
			reusable: true,
			displayKey: windowDisplayKey(m),
		})),
	};
}
function fixture(initial: TreeMessage[], current: TreeMessage[]) {
	const reads: number[] = [];
	const source: PretextDocumentLoadOptions = {
		fetchPage: async (_, opts) => {
			if (opts.afterSeq == null) return page(initial);
			expect(opts.messageVersion).toBeUndefined();
			reads.push(opts.afterSeq);
			const rows = current.filter((m) => (m.seq as number) > (opts.afterSeq as number));
			return {
				...page(rows.slice(0, opts.limit), reads.length + 1),
				hasNext: rows.length > opts.limit,
			};
		},
		fetchManifest: async (_, opts) =>
			manifest(
				current.filter(
					(m) =>
						(m.seq as number) > opts.afterSeq && (m.seq as number) <= (opts.throughSeq ?? Infinity),
				),
				opts.throughSeq,
			),
		locateMessage: async (_, id) => ({ seq: current.find((m) => m.id === id)?.seq ?? 0 }),
	};
	return { source, reads };
}
const ids = (co: PretextLayoutCoordinator) => co.getSnapshot().input?.messages.map((m) => m.id);

describe("verified history window", () => {
	for (const hasPrev of [false, true])
		test(`v2-only: a deleted first ID is not a denied document (hasPrev=${hasPrev})`, async () => {
			const co = new PretextLayoutCoordinator();
			const a = text("A", 10),
				b = text("B", 15),
				c = text("C", 18);
			const n = `deleted-v2-${hasPrev}`;
			const { source } = fixture([a, b], [b, c]);
			let locates = 0,
				pages = 0;
			source.fetchManifest = async () => null;
			source.locateMessage = async () => {
				locates++;
				throw Object.assign(new Error("missing message"), { status: 404 });
			};
			source.fetchPage = async (_, q) => {
				if (pages++ === 0) return { ...page([a, b]), hasPrev };
				expect(q.afterSeq).toBe(hasPrev ? 9 : -1);
				return { ...page([b, c], 2), hasPrev };
			};
			await co.load(n, options, source);
			try {
				expect(await co.historyRecovery("ready", view)).toBe(true);
				expect(ids(co)).toEqual(["B", "C"]);
				expect(locates).toBe(hasPrev ? 1 : 0);
				source.fetchPage = async () => {
					throw Object.assign(new Error("missing document"), { status: 404 });
				};
				co.setLoadOptions(source);
				await co.historyRecovery("ready", view);
				expect(co.getSnapshot().input).toBeUndefined();
			} finally {
				co.cancel();
			}
		});
	for (const survives of [true, false])
		test(`v2-only: a deleted detached end retries around the reader before using the tail (survives=${survives})`, async () => {
			const co = new PretextLayoutCoordinator();
			const a = text("reading", 10),
				end = text("cancelled", 15),
				tail = text("latest", 400);
			const { source } = fixture([tail], [a, tail]);
			const reads: Array<number | undefined> = [];
			source.fetchManifest = async () => null;
			source.locateMessage = async (_, id) => {
				if (survives && id === a.id) return { seq: 12 };
				throw Object.assign(new Error("missing message"), { status: 404 });
			};
			source.fetchPage = async (_, q) => {
				reads.push(q.aroundSeq);
				if (q.aroundSeq == null) return { ...page([tail]), hasPrev: true };
				if (reads.length === 2) return { ...page([a, end]), hasPrev: true, hasNext: true };
				return survives ? { ...page([{ ...a, seq: 12 }]), hasPrev: true, hasNext: true } : page([]);
			};
			try {
				await co.load(`deleted-end-${survives}`, options, source);
				await co.loadAround(10, options);
				expect(await co.historyRecovery("ready", view)).toBe(false);
				expect(ids(co)).toEqual(["reading", "cancelled"]);
				expect(reads).toEqual([undefined, 10]);
				expect(await co.historyRecovery("check", view)).toBe(true);
				expect(ids(co)).toEqual(survives ? ["reading"] : ["latest"]);
				expect(reads).toEqual(survives ? [undefined, 10, 12] : [undefined, 10, 10, undefined]);
				expect(co.getSnapshot().hasNext).toBe(survives);
			} finally {
				co.cancel();
			}
		});
	for (const mode of ["http", "ws", "during-recovery", "v2"])
		test(`detached endpoint ask is included without admitting unrelated tail: ${mode}`, async () => {
			const co = new PretextLayoutCoordinator();
			const a = text("A", 5),
				c = text("C", 40),
				tail = text("tail", 60);
			const card = rowWithElements({ ...text("ask", 41), role: "system", askInsertVersion: 10 }, [
				{ type: "ask_in_passing", sourceMessageId: "C", status: "pending" },
			]) as TreeMessage;
			const rows = [a, c, tail];
			const { source } = fixture([tail], rows);
			const fetch = source.fetchPage as NonNullable<typeof source.fetchPage>;
			source.fetchPage = async (...args) => {
				if (args[1].aroundSeq != null) return { ...page([a, c]), hasNext: true };
				if (mode === "v2" && args[1].afterSeq != null) return page(rows);
				return fetch(...args);
			};
			if (mode === "v2") source.fetchManifest = async () => null;
			await co.load(`detached-${mode}`, options, source);
			await co.loadAround(40, options);
			try {
				expect(await co.historyRecovery("ready", view)).toBe(true);
				expect(ids(co)).toEqual(["A", "C"]);
				if (mode === "during-recovery") await co.historyRecovery("begin", view);
				// The acknowledged seq may already be stale: a second insert shifts the card.
				rows.splice(2, 0, text("intervening", 41), { ...card, seq: 42 });
				const ack = mode === "ws" ? { ...card, askInsertVersion: undefined } : card;
				const handled = co.upsertMessage(ack, view);
				if (!handled) await co.refreshAskInPassing(view);
				else await co.historyRecovery("ready", view);
				expect(ids(co)).toEqual(["A", "C", "intervening", "ask"]);
				expect(co.getSnapshot().input?.newestLoadedSeq).toBe(42);
				expect(co.getSnapshot().hasNext).toBe(true);
				co.upsertMessage({ ...card }, view);
				expect(ids(co)).toEqual(["A", "C", "intervening", "ask"]);
			} finally {
				co.cancel();
			}
		});
	test("a moved endpoint ask must be present on a bounded retry, not just located", async () => {
		const a = text("A", 1),
			c = text("C", 40),
			other = text("other", 41),
			ask = text("ask", 42);
		const previous = {
			messages: [a, c],
			hasPrev: false,
			hasNext: true,
			messageVersion: 0,
			oldestLoadedSeq: 1,
		};
		const { source } = fixture([a, c], [a, c, other, ask]);
		let shifted = false,
			aroundReads = 0;
		source.locateMessage = async (_, id) => ({ seq: id === "ask" ? (shifted ? 42 : 41) : 40 });
		const read = (recoverSlice: boolean) =>
			refreshPretextDocumentWindow("ask-moved", previous, {
				...source,
				recoveryAskIds: ["ask"],
				recoverSlice,
			});
		expect(await read(false)).toBeUndefined();
		source.fetchPage = async (_, q) => {
			aroundReads++;
			return { ...page(q.aroundSeq === 42 ? [c, other, ask] : [c, other]), hasNext: true };
		};
		expect(await read(true)).toBeUndefined();
		shifted = true;
		expect((await read(true))?.messages).toEqual([c, other, ask]);
		expect(aroundReads).toBe(2);
	});
	for (const path of ["manifest", "tail", "around", "older", "newer"])
		test(`${path} 404 retires visible and cached private content`, async () => {
			const n = `revoked-${path}`;
			const co = new PretextLayoutCoordinator();
			const a = text("A", 1);
			const { source } = fixture([a], [a]);
			const deny = async () => {
				throw Object.assign(new Error("not found"), { status: 404 });
			};
			source.fetchManifest = deny;
			let stage = "first";
			source.fetchPage = async (_, q) => {
				if (stage === "first") return { ...page([a]), hasPrev: true };
				if (stage === "jump" && q.aroundSeq != null) return { ...page([a]), hasNext: true };
				return deny();
			};
			await co.load(n, options, source);
			co.publishDocumentSnapshot();
			if (path === "newer") {
				stage = "jump";
				await co.loadAround(1, options);
			}
			stage = "revoked";
			if (path === "manifest") await co.historyRecovery("ready", view);
			if (path === "tail")
				await co.load(n, options, { ...source, forceTailReload: true }).catch(() => {});
			if (path === "older") await co.loadOlder(options, view).catch(() => {});
			if (path === "around") await co.loadAround(1, options).catch(() => {});
			if (path === "newer") await co.loadNewer(options, view).catch(() => {});
			expect(co.getSnapshot().input).toBeUndefined();
			expect(co.getSnapshot().index).toBeUndefined();
			co.publishDocumentSnapshot();
			expect(peekCachedPretextDocument(n)).toBeNull();
			co.cancel();
		});
	test("one fresh tail verifies a pinned first screen, but never appends a disjoint C", async () => {
		const a = text("A", 10),
			before = tool("M", 12),
			after = { ...before, blocks: [...before.blocks, ...text("B", 12).blocks] },
			c = text("C", 19);
		const previous = {
			messages: [a, before],
			hasPrev: true,
			hasNext: false,
			oldestLoadedSeq: 10,
			messageVersion: 1,
		};
		for (const moved of [false, true]) {
			const current = moved ? [a, after, c] : [a, after];
			const { source } = fixture(previous.messages, current);
			let requests = 0;
			const fetch = source.fetchPage as NonNullable<typeof source.fetchPage>;
			source.fetchPage = async (...args) => {
				requests++;
				if (args[1].afterSeq != null) return fetch(...args);
				expect(args[1].limit).toBe(2);
				return { ...page(current.slice(-2)), hasPrev: true };
			};
			const manifestFetch = source.fetchManifest as NonNullable<typeof source.fetchManifest>;
			source.fetchManifest = async (...args) => {
				requests++;
				return manifestFetch(...args);
			};
			source.locateMessage = async () => {
				requests++;
				return { seq: 10 };
			};
			const next = await refreshPretextDocumentWindow("first-screen", previous, {
				...source,
				recoveryPinned: () => true,
			});
			expect(next?.messages).toEqual(current);
			expect(requests).toBe(moved ? 5 : 1);
		}
	});
	describe("a pinned reader returning to a cached session", () => {
		const pinned = () => ({ ...view(), pinnedToBottom: true });
		const last = (co: PretextLayoutCoordinator, count: number) => ids(co)?.slice(-count);
		const statusOf = (co: PretextLayoutCoordinator, id: string) => {
			const row = co.getSnapshot().input?.messages.find((message) => message.id === id);
			return row && messageBody(row)[0].status;
		};
		/** `cached` was on screen earlier, `current` is what the server holds now. The
		 * rows above the newest page stay unread until `openHistory` is called. */
		async function reopened(name: string, cached: TreeMessage[], current: TreeMessage[]) {
			const co = new PretextLayoutCoordinator();
			const { source } = fixture(cached, current);
			const history = Promise.withResolvers<void>();
			const tails: number[] = [];
			const fetch = source.fetchPage as NonNullable<typeof source.fetchPage>;
			const manifestFetch = source.fetchManifest as NonNullable<typeof source.fetchManifest>;
			let opened = false;
			source.fetchPage = async (...args) => {
				if (args[1].afterSeq != null) return fetch(...args);
				if (!opened) return { ...page(cached), hasPrev: true };
				tails.push(args[1].limit);
				return { ...page(current.slice(-args[1].limit)), hasPrev: true };
			};
			source.fetchManifest = async (...args) => {
				await history.promise;
				return manifestFetch(...args);
			};
			await co.load(name, options, source);
			opened = true;
			return { co, source, tails, openHistory: () => history.resolve() };
		}
		const until = async (check: () => boolean) => {
			for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(1);
			expect(check()).toBe(true);
		};
		const old = Array.from({ length: 150 }, (_, i) => text(`T${i}`, i + 1));

		test("sees the newest messages before the older rows are checked", async () => {
			const stuck = tool("stuck", 40, "running");
			const cached = [...old.slice(0, 39), stuck, ...old.slice(40)];
			const fresh = Array.from({ length: 5 }, (_, i) => text(`new${i}`, 151 + i));
			const current = [
				...old.slice(0, 39),
				tool("stuck", 40, "success"),
				...old.slice(40),
				...fresh,
			];
			const { co, tails, openHistory } = await reopened("tail-first", cached, current);
			try {
				const recovery = co.historyRecovery("ready", pinned);
				await until(() => last(co, 1)?.[0] === "new4");
				expect(tails).toEqual([100]);
				expect(ids(co)).toEqual(current.map((row) => row.id));
				expect(statusOf(co, "stuck")).toBe("running");
				openHistory();
				expect(await recovery).toBe(true);
				expect(ids(co)).toEqual(current.map((row) => row.id));
				expect(statusOf(co, "stuck")).toBe("success");
				expect(tails).toEqual([100]);
			} finally {
				co.cancel();
			}
		});
		test("keeps receiving messages while the older rows are checked", async () => {
			const current = [...old, tool("work", 151, "running")];
			const { co, openHistory } = await reopened("live-tail", old, current);
			try {
				const recovery = co.historyRecovery("ready", pinned);
				await until(() => last(co, 1)?.[0] === "work");
				// A new message, a finished tool and a new body of a row in the newest page.
				co.upsertMessage(text("live", 152), pinned);
				co.applyLivePatch((rows) =>
					patchToolCallFields(rows, "work", {
						status: "success",
						toolCallId: "ledger-work-1",
						executionAttempt: 1,
					}),
				);
				expect(last(co, 2)).toEqual(["work", "live"]);
				expect(statusOf(co, "work")).toBe("success");
				openHistory();
				expect(await recovery).toBe(true);
				expect(ids(co)).toEqual([...current.map((row) => row.id), "live"]);
				expect(statusOf(co, "work")).toBe("success");
			} finally {
				co.cancel();
			}
		});
		test("reads the newest page again when an event raced it", async () => {
			const current = [...old, text("first", 151)];
			const { co, source, tails, openHistory } = await reopened("raced-tail", old, current);
			const fetch = source.fetchPage as NonNullable<typeof source.fetchPage>;
			source.fetchPage = async (...args) => {
				const result = await fetch(...args);
				if (args[1].afterSeq == null && tails.length === 1) {
					const raced = text("raced", 152);
					current.push(raced);
					co.upsertMessage(raced, pinned);
				}
				return result;
			};
			co.setLoadOptions(source);
			try {
				const recovery = co.historyRecovery("ready", pinned);
				await until(() => last(co, 1)?.[0] === "raced");
				expect(tails).toHaveLength(2);
				openHistory();
				expect(await recovery).toBe(true);
				expect(ids(co)).toEqual(current.map((row) => row.id));
			} finally {
				co.cancel();
			}
		});
		test("still corrects the older rows when every read of the newest page is raced", async () => {
			const cached = [...old.slice(0, 39), tool("stuck", 40, "running"), ...old.slice(40)];
			const current = [...old.slice(0, 39), tool("stuck", 40, "success"), ...old.slice(40)];
			const { co, source, openHistory } = await reopened("always-raced", cached, current);
			const fetch = source.fetchPage as NonNullable<typeof source.fetchPage>;
			let seq = 150;
			source.fetchPage = async (...args) => {
				const result = await fetch(...args);
				if (args[1].afterSeq == null) {
					const raced = text(`busy${++seq}`, seq);
					current.push(raced);
					co.upsertMessage(raced, pinned);
				}
				return result;
			};
			co.setLoadOptions(source);
			openHistory();
			try {
				expect(await co.historyRecovery("ready", pinned)).toBe(true);
				expect(statusOf(co, "stuck")).toBe("success");
			} finally {
				co.cancel();
			}
		});
		test("shows the newest page alone across a gap, then fills it in", async () => {
			const missed = Array.from({ length: 130 }, (_, i) => text(`M${i}`, 151 + i));
			const current = [...old, ...missed];
			const { co, openHistory } = await reopened("gap", old, current);
			const windows: string[] = [];
			co.subscribe(() => windows.push(ids(co)?.join() ?? ""));
			try {
				const recovery = co.historyRecovery("ready", pinned);
				await until(() => last(co, 1)?.[0] === "M129");
				// Never the old rows next to messages they aren't adjacent to.
				expect(ids(co)).toEqual(current.slice(-100).map((row) => row.id));
				openHistory();
				expect(await recovery).toBe(true);
				expect(ids(co)).toEqual(current.map((row) => row.id));
				const whole = current.map((row) => row.id).join();
				for (const window of windows) expect(whole).toContain(window);
			} finally {
				co.cancel();
			}
		});
	});
	test("publish only verified post-subscription round seeds and request missing projections once", async () => {
		const co = new PretextLayoutCoordinator();
		const first = text("first", 4);
		const { source } = fixture([first], [first]);
		const projections: unknown[] = [];
		const rounds = { rounds: [], hasMore: true };
		let stage = "initial";
		source.fetchPage = async () => ({
			...page([first]),
			hasPrev: true,
			rounds:
				stage === "initial"
					? { rounds: [], hasMore: false }
					: stage === "omitted"
						? undefined
						: rounds,
		});
		source.onRecoveredRounds = (id, page) => projections.push([id, page]);
		const pinned = () => ({ ...view(), pinnedToBottom: true });
		try {
			await co.load("rounds", options, source);
			await co.historyRecovery("begin", pinned);
			expect(projections).toEqual([]);
			stage = "verified";
			await co.historyRecovery("ready", pinned);
			expect(projections).toEqual([["rounds", rounds]]);
			await co.historyRecovery("check", pinned);
			expect(projections).toHaveLength(1);
			stage = "omitted";
			await co.historyRecovery("begin", pinned);
			await co.historyRecovery("ready", pinned);
			expect(projections).toEqual([
				["rounds", rounds],
				["rounds", undefined],
			]);
		} finally {
			co.cancel();
		}
	});
	test("a blocked socket still checks warm content, then ready requires a fresh post-barrier read", async () => {
		const co = new PretextLayoutCoordinator();
		const a = text("A", 0),
			b = text("B", 3),
			c = text("C", 9);
		const current = [a, b];
		const { source } = fixture([a], current);
		await co.load("without-ws", options, source);
		const offline = Promise.withResolvers<void>();
		co.subscribe(() => {
			if (co.getSnapshot().historyRetrying) offline.resolve();
		});
		try {
			await co.historyRecovery("begin", view);
			await offline.promise;
			expect(ids(co)).toEqual(["A", "B"]);
			current.push(c);
			co.upsertMessage(c, view);
			expect(ids(co)).toEqual(["A", "B"]);
			expect(await co.historyRecovery("check", view)).toBe(true);
			expect(co.getSnapshot().historyRetrying).toBe(true);
			expect(ids(co)).toEqual(["A", "B", "C"]);
			current.push(text("D", 10));
			await co.historyRecovery("ready", view);
			expect(ids(co)).toEqual(["A", "B", "C", "D"]);
			expect(co.getSnapshot().historyRetrying).toBe(false);
		} finally {
			co.cancel();
		}
	});
	test("only unchanged REST rows can be reused; re-read the old endpoint including an appended block", async () => {
		const a = text("A", 0),
			m = text("M", 4),
			c = text("C", 8);
		const changed = { ...m, blocks: [...m.blocks, ...text("B", 4).blocks] };
		const { source, reads } = fixture([a, m], [a, changed, c]);
		const first = await loadPretextDocumentTail("proof", source);
		expect(windowDisplayKey(a)).toBeDefined();
		const next = await refreshPretextDocumentWindow("proof", first, source);
		expect(messageBody(next?.messages[1]).map((e) => e.text)).toEqual(["M", "B"]);
		expect(reads).toEqual([3]);
		expect(next?.messages[0]).toBe(a);
		reads.length = 0;
		await refreshPretextDocumentWindow("proof", { ...first, messages: [{ ...a }, m] }, source);
		expect(reads[0]).toBe(-1);
	});
	test("an empty document can acquire its first row and a deleted last row disappears", async () => {
		for (const [initial, current] of [
			[[], [text("A", 0)]],
			[[text("A", 0)], []],
		]) {
			const { source } = fixture(initial, current);
			const first = await loadPretextDocumentTail("empty", source);
			const next = await refreshPretextDocumentWindow("empty", first, source);
			expect(next?.messages).toEqual(current);
		}
	});
	test("does not chase the tail or require equal global versions; rejects wrong membership", async () => {
		const a = tool("A", 0),
			b = tool("B", 5),
			c = tool("C", 12);
		const { source } = fixture([a, c], [a, b, c]);
		const first = await loadPretextDocumentTail("pin", source);
		const bounds: (number | undefined)[] = [];
		source.fetchManifest = async (_, q) => {
			bounds.push(q.throughSeq);
			return manifest([a, b, c]);
		};
		const next = await refreshPretextDocumentWindow("pin", first, { ...source, pageSize: 1 });
		expect(next?.messages).toEqual([a, b, c]);
		expect(bounds).toEqual([undefined, 12]);
		source.fetchPage = async () => page([a, c]);
		expect(await refreshPretextDocumentWindow("pin", first, source)).toBeUndefined();
	});
	test("a later structural change to a previously read interval rejects the staged prefix", async () => {
		const a = tool("A", 0),
			b = tool("B", 1),
			c = tool("C", 2);
		const { source } = fixture([a], [a, b, c]);
		const first = await loadPretextDocumentTail("structure", source);
		source.fetchManifest = async (_, q) => manifest(q.throughSeq == null ? [a, b, c] : [a, c]);
		expect(await refreshPretextDocumentWindow("structure", first, source)).toBeUndefined();
	});
	for (const lod of [1, 2, 3, 4, 5] as const)
		test(`L${lod}: never group unverified C with A or cache AC before B`, async () => {
			const co = new PretextLayoutCoordinator();
			const a = tool("A", 0),
				b = tool("B", 1),
				c = tool("C", 2);
			const n = `recovery-L${lod}`;
			const { source } = fixture([a], [a, b, c]);
			await co.load(n, { ...options, lod }, source);
			const geometry = () => co.getSnapshot().items?.map((it) => [it.spec.key, it.measured.height]);
			const before = geometry();
			co.historyRecovery("begin", view);
			expect(co.upsertMessage(c, view)).toBe(true);
			expect(ids(co)).toEqual(["A"]);
			co.publishDocumentSnapshot();
			expect(peekCachedPretextDocument(n)?.messages.some((m) => m.id === "C")).not.toBe(true);
			await co.historyRecovery("ready", view);
			expect(ids(co)).toEqual(["A", "B", "C"]);
			expect(geometry()?.[0]).toEqual(before?.[0]);
			co.cancel();
		});
	test("warm AC: preserve the latest of 20 output updates, without resurrecting a retry or overriding completion", async () => {
		for (const kind of ["running", "retry", "terminal", "completed-during-read"]) {
			const a = text("A", 0),
				b = text("B", 1),
				c = tool("C", 2, "running");
			const n = `warm-${kind}`;
			const latest = tool(
				"C",
				2,
				kind === "terminal" ? "success" : "running",
				kind === "retry" ? 2 : 1,
			);
			const { source } = fixture([a, c], [a, b, latest]);
			const old = new PretextLayoutCoordinator();
			await old.load(n, options, source);
			old.reset();
			const co = new PretextLayoutCoordinator();
			const gate = Promise.withResolvers<void>(),
				opened = Promise.withResolvers<void>();
			const fetchPage = source.fetchPage as NonNullable<typeof source.fetchPage>;
			const delayed = {
				...source,
				fetchPage: async (...args: Parameters<typeof fetchPage>) => {
					opened.resolve();
					await gate.promise;
					return fetchPage(...args);
				},
			};
			expect(co.restore(n, options, delayed)).toBe(true);
			const read = co.historyRecovery("ready", view);
			await opened.promise;
			for (let i = 1; i <= 20; i++)
				expect(
					co.applyLivePatch(
						(rows) => patchToolLiveOutput(rows, "C", { output: `line-${i}` }),
						view,
					),
				).toBe(true);
			if (kind === "completed-during-read")
				co.applyLivePatch(
					(rows) => patchToolCallFields(rows, "C", { status: "success", outputJson: "complete" }),
					view,
				);
			gate.resolve();
			await read;
			expect(ids(co)).toEqual(["A", "B", "C"]);
			const last = messageBody(co.getSnapshot().input?.messages.at(-1))[0];
			expect(last._streamingOutput).toBe(kind === "running" ? "line-20" : undefined);
			if (kind === "completed-during-read") expect(last.outputJson).toBe("complete");
			co.cancel();
		}
	});

	test("automatic retry follows a failed read and late persisted frames without another reconnect", async () => {
		const a = text("A", 0),
			b = text("B", 1),
			c = text("C", 2);
		const { source } = fixture([a], [a, b, c]);
		const co = new PretextLayoutCoordinator();
		let fail = true;
		const fetchManifest = source.fetchManifest as NonNullable<typeof source.fetchManifest>;
		source.fetchManifest = async (...args) => {
			if (fail) {
				fail = false;
				throw new Error("temporary outage");
			}
			return fetchManifest(...args);
		};
		await co.load("retry", options, source);
		try {
			await co.historyRecovery("begin", view);
			expect(await co.historyRecovery("check", view)).toBe(false);
			expect(fail).toBe(true);
			expect(await co.historyRecovery("ready", view)).toBe(false);
			expect(co.getSnapshot().historyRetrying).toBe(true);
			co.upsertMessage(c, view);
			expect(ids(co)).toEqual(["A"]);
			const done = Promise.withResolvers<void>();
			co.subscribe(() => {
				if (!co.getSnapshot().historyRetrying && ids(co)?.length === 3) done.resolve();
			});
			await done.promise;
			expect(ids(co)).toEqual(["A", "B", "C"]);
		} finally {
			co.cancel();
		}
	});
	test("paging older messages preserves the sync state, suspending clears it", async () => {
		const co = new PretextLayoutCoordinator();
		await co.load("retry-while-paging", options, {
			fetchPage: async (_, opts) =>
				opts.beforeSeq == null ? { ...page([text("B", 1)]), hasPrev: true } : page([text("A", 0)]),
			fetchManifest: async () => {
				throw new Error("offline");
			},
			locateMessage: async () => ({ seq: 1 }),
		});
		try {
			await co.historyRecovery("ready", view);
			expect(co.getSnapshot().historyRetrying).toBe(true);
			expect(await co.loadOlder(options, view)).toBe(1);
			expect(co.getSnapshot().historyRetrying).toBe(true);
			co.setSuspended(true);
			expect(co.getSnapshot().historyRetrying).toBe(false);
		} finally {
			co.cancel();
		}
	});
	test("resubscribing during a retry never publishes a false recovery between checks", async () => {
		const co = new PretextLayoutCoordinator();
		const a = text("A", 0);
		const { source } = fixture([a], [a, text("B", 1)]);
		const fetchManifest = source.fetchManifest;
		source.fetchManifest = async () => {
			throw new Error("offline");
		};
		await co.load("resubscribe-retry", options, source);
		try {
			await co.historyRecovery("ready", view);
			expect(co.getSnapshot().historyRetrying).toBe(true);
			const transitions: boolean[] = [];
			co.subscribe(() => transitions.push(!!co.getSnapshot().historyRetrying));
			await co.historyRecovery("begin", view);
			source.fetchManifest = fetchManifest;
			// REST can fill the gap before the new subscription snapshot arrives.
			expect(await co.historyRecovery("check", view)).toBe(true);
			expect(ids(co)).toEqual(["A", "B"]);
			expect(transitions).not.toContain(false);
			expect(await co.historyRecovery("ready", view)).toBe(true);
			expect(transitions.filter((retrying) => !retrying)).toHaveLength(1);
			expect(co.getSnapshot().historyRetrying).toBe(false);
		} finally {
			co.cancel();
		}
	});
	test("a fresh subscription and a late deletion each fence the old response, including an unknown id", async () => {
		const a = text("A", 0),
			b = text("B", 1),
			c = text("C", 2);
		for (const mode of ["begin", "delete", "denied", "reset"]) {
			const co = new PretextLayoutCoordinator();
			const n = `boundary-${mode}`;
			const { source } = fixture([a], [a, b, c]);
			const gate = Promise.withResolvers<void>();
			const started = Promise.withResolvers<void>();
			const fetch = source.fetchPage as NonNullable<typeof source.fetchPage>;
			source.fetchPage = async (...args) => {
				if (args[1].afterSeq != null) {
					started.resolve();
					await gate.promise;
				}
				return fetch(...args);
			};
			await co.load(n, options, source);
			co.publishDocumentSnapshot();
			const read = co.historyRecovery("ready", view);
			await started.promise;
			if (mode === "delete") co.removeMessages(["B"], view);
			if (mode === "reset") co.reset();
			if (mode === "begin" || mode === "denied") await co.historyRecovery(mode, view);
			gate.resolve();
			expect(await read).toBe(false);
			expect(ids(co)).toEqual(mode === "denied" || mode === "reset" ? undefined : ["A"]);
			if (mode === "denied") expect(peekCachedPretextDocument(n)).toBeNull();
			co.cancel();
		}
	});
	test("a failed jump does not abandon a suspended recovery", async () => {
		const co = new PretextLayoutCoordinator();
		const a = text("A", 0),
			b = text("B", 1);
		const { source } = fixture([a], [a, b]);
		const fetch = source.fetchPage as NonNullable<typeof source.fetchPage>;
		source.fetchPage = async (...args) => {
			if (args[1].aroundSeq != null) throw new Error("jump failed");
			return fetch(...args);
		};
		await co.load("jump", options, source);
		await co.historyRecovery("begin", view);
		await expect(co.loadAround(4, options)).rejects.toThrow("jump failed");
		co.upsertMessage(text("C", 2), view);
		expect(ids(co)).toEqual(["A"]);
		await co.historyRecovery("ready", view);
		expect(ids(co)).toEqual(["A", "B"]);
		co.cancel();
	});
	test("a deleted detached endpoint cannot hide every newer row", async () => {
		const a = text("A", 0),
			b = text("B", 2);
		const { source } = fixture([b], [b]);
		source.locateMessage = async () => {
			throw Object.assign(new Error("deleted"), { status: 404 });
		};
		for (const messages of [[a], []]) {
			const next = await refreshPretextDocumentWindow(
				"deleted",
				{ messages, oldestLoadedSeq: 0, hasPrev: false, hasNext: true, messageVersion: 0 },
				source,
			);
			expect(next?.messages).toEqual([b]);
			expect(next?.hasNext).toBe(false);
		}
	});
	test("bounded recovery follows the live edge or stays on the visible history slice on budget exhaustion", async () => {
		const a = tool("A", 0),
			b = tool("B", 1),
			c = tool("C", 2);
		for (const pinnedToBottom of [true, false]) {
			const co = new PretextLayoutCoordinator();
			const { source } = fixture([a], [a, b, c]);
			let first = true;
			source.fetchPage = async (_, q) => {
				if (first) {
					first = false;
					return page([a]);
				}
				if (q.afterSeq != null) {
					q.onResponseBytes?.(9 * 1024 * 1024);
					return page([a]);
				}
				if (pinnedToBottom) {
					expect(q.aroundSeq).toBeUndefined();
					return { ...page([b, c]), hasPrev: true };
				}
				expect(q.aroundSeq).toBe(0);
				return { ...page([a, b]), hasNext: true };
			};
			await co.load(`budget-${pinnedToBottom}`, options, source);
			const getView = () => ({ ...view(), pinnedToBottom });
			expect(await co.historyRecovery("ready", getView)).toBe(false);
			// A pinned reader already has the newest page; only what is above it failed.
			expect(ids(co)).toEqual(pinnedToBottom ? ["B", "C"] : ["A"]);
			expect(await co.historyRecovery("check", getView)).toBe(true);
			expect(ids(co)).toEqual(pinnedToBottom ? ["B", "C"] : ["A", "B"]);
			expect(co.getSnapshot().hasNext).toBe(!pinnedToBottom);
			co.cancel();
		}
	});
	test("an append beyond the fixed endpoint queues a single follow-up and does not cancel an older prefix", async () => {
		const co = new PretextLayoutCoordinator();
		const a = text("A", 0),
			b = text("B", 3),
			c = text("C", 7),
			d = text("D", 9);
		const current = [a, b, c];
		const { source } = fixture([a], current);
		const first = Promise.withResolvers<void>(),
			opened = Promise.withResolvers<void>(),
			done = Promise.withResolvers<void>();
		const fetch = source.fetchPage as NonNullable<typeof source.fetchPage>;
		let calls = 0;
		source.fetchPage = async (...args) => {
			const page = await fetch(...args);
			if (args[1].afterSeq != null && ++calls === 1) {
				opened.resolve();
				await first.promise;
				expect(args[1].signal?.aborted).toBe(false);
			}
			return page;
		};
		await co.load("new-tail", options, source);
		const commits: string[] = [];
		co.subscribe(() => {
			const visible = ids(co)?.join("");
			if (visible) commits.push(visible);
			if (visible === "ABCD") done.resolve();
		});
		try {
			const recovery = co.historyRecovery("ready", view);
			await opened.promise;
			current.push(d);
			for (let i = 0; i < 20; i++) {
				co.upsertMessage(d, view);
				expect(co.historyRecovery("check", view)).toBe(recovery);
			}
			first.resolve();
			expect(await recovery).toBe(true);
			expect(ids(co)).toEqual(["A", "B", "C"]);
			await done.promise;
			expect(calls).toBe(2);
			expect(commits).toEqual(["ABC", "ABCD"]);
		} finally {
			first.resolve();
			co.cancel();
		}
	});

	test("over-limit gap never splices an unverified suffix or sends a pinned reader to an old prefix", async () => {
		const a = text("A", 0);
		const current = [a, ...Array.from({ length: 502 }, (_, i) => text(`B${i}`, i + 1))];
		const { source } = fixture([a], current);
		const first = await loadPretextDocumentTail("huge", source);
		source.fetchManifest = async (_, q) => {
			const upper = q.throughSeq ?? 502;
			const slice = current.filter(
				(row) => Number(row.seq) > q.afterSeq && Number(row.seq) <= upper,
			);
			return { ...manifest(slice.slice(0, q.limit), upper), hasNext: slice.length > q.limit };
		};
		const fetch = source.fetchPage as NonNullable<typeof source.fetchPage>;
		source.fetchPage = async (...args) =>
			args[1].afterSeq == null ? { ...page(current.slice(-40)), hasPrev: true } : fetch(...args);
		const pinned = await refreshPretextDocumentWindow("huge", first, {
			...source,
			recoveryPinned: () => true,
		});
		expect(pinned?.messages.length).toBe(40);
		expect(pinned?.newestLoadedSeq).toBe(502);
		expect(pinned?.hasPrev).toBe(true);
		const older = await refreshPretextDocumentWindow("huge", first, source);
		expect(older?.messages.length).toBe(500);
		expect(older?.newestLoadedSeq).toBe(499);
		expect(older?.hasNext).toBe(true);
	});
	const mobile = { ...options, contentWidth: 352, widthBucket: "352", gap: 4, segmentGap: 12 };
	for (const lod of [1, 2, 3, 4, 5] as const) {
		test(`L${lod}: a multi-block thought is one run, without coalescing tools in the same message`, async () => {
			const n = `restore-run-${lod}`;
			const build = { ...mobile, lod };
			const a = messageBody(tool("A", 0))[0],
				b = messageBody(tool("B", 0))[0],
				c = messageBody(tool("C", 0))[0];
			const thought = [
				{ type: "reasoning", id: "first", text: "inspect" },
				{ type: "text", id: "blank", text: "  \n" },
				{ type: "reasoning", id: "rest", text: "the files" },
				{ type: "reasoning", id: "more", text: "and folders" },
			];
			const message = text("m", 0);
			const initial = rowWithElements(message, [...thought, a, c]) as TreeMessage;
			const current = rowWithElements(message, [...thought, a, b, c]) as TreeMessage;
			const { source } = fixture([initial], [current]);
			const cold = new PretextLayoutCoordinator();
			await cold.load(n, build, source);
			const total = cold.getSnapshot().index?.totalHeight;
			if (total == null) throw new Error("missing cold layout");
			cold.reset();
			const co = new PretextLayoutCoordinator();
			const heights = () =>
				new Map(co.getSnapshot().items?.map((item) => [item.spec.key, item.measured.height]));
			try {
				expect(co.restore(n, build, source)).toBe(true);
				const original = heights();
				expect(original.size).toBe(3);
				expect(co.getSnapshot().index?.totalHeight).toBeCloseTo(total, 5);
				expect(await co.historyRecovery("ready", view)).toBe(true);
				const restored = heights();
				expect(restored.size).toBe(4);
				for (const [key, height] of original) expect(restored.get(key)).toBe(height);
			} finally {
				co.cancel();
			}
		});
	}
	for (const lod of [3, 4, 5] as const) {
		for (const mode of ["append", "checkpoint"] as const) {
			test(`L${lod}: ${mode} joins new actions without resizing committed cards`, async () => {
				const co = new PretextLayoutCoordinator();
				const calls = ["Read", "Read", "Read", "Grep", "Grep"].map((name, i) => ({
					...messageBody(tool(`call-${i}`, i))[0],
					name,
					inputJson: name === "Read" ? { file_path: `file-${i}.ts` } : { pattern: `query-${i}` },
				}));
				const row = (i: number) => rowWithElements(text(`m${i}`, i), [calls[i]]) as TreeMessage;
				const { source } = fixture(
					[row(0)],
					calls.map((_, i) => row(i)),
				);
				await co.load(`join-${mode}-${lod}`, { ...mobile, lod }, source);
				const geometry = () => {
					const { items, index } = co.getSnapshot();
					if (!items || !index) throw new Error("missing card geometry");
					return items.map(({ spec, measured }, i) => [
						spec.key,
						index.itemStart(i),
						index.itemEnd(i),
						measured.height,
						measured.contentWidth,
						spec.opts?.inRun,
						spec.opts?.isLast,
					]);
				};
				const joined = (count: number) => {
					const { items, index } = co.getSnapshot();
					if (!items || !index) throw new Error("missing card geometry");
					expect(items).toHaveLength(count);
					expect(computeToolRunFrames(items)).toEqual([
						{ key: "run:tool-call-0", start: 0, end: count - 1 },
					]);
					expect(items.map(({ spec }) => spec.cardRun)).toEqual([
						...Array(count - 1).fill("joined"),
						"last",
					]);
					for (let i = 1; i < count; i++) expect(index.itemStart(i)).toBe(index.itemEnd(i - 1));
				};
				try {
					expect(computeToolRunFrames(co.getSnapshot().items ?? [])).toEqual([]);
					for (let i = 1; i < calls.length; i++) {
						const old = geometry();
						if (mode === "append") {
							expect(co.setStreamingMessage({ ...row(i), id: "__streaming__" }, view)).toBe(true);
							joined(i + 1);
							expect(geometry().slice(0, i)).toEqual(old);
							co.setStreamingMessage(null, view);
							expect(geometry()).toEqual(old);
							expect(co.getSnapshot().items?.at(-1)?.spec.cardRun).toBe(
								i === 1 ? undefined : "last",
							);
							expect(co.appendMessage(row(i), view)).toBe(true);
						} else {
							const next = rowWithElements(text("m0", 0), calls.slice(0, i + 1)) as TreeMessage;
							expect(co.upsertMessage({ ...next, bodyRevision: i + 1 }, view)).toBe(true);
						}
						joined(i + 1);
						expect(geometry().slice(0, i)).toEqual(old);
					}
					const complete = geometry();
					co.rebuild({ ...mobile, lod });
					joined(5);
					expect(geometry()).toEqual(complete);
					co.appendMessage(text("answer", 5), view);
					co.appendMessage(
						rowWithElements(text("next", 6), [
							{ ...calls[0], id: "next", tcId: "next" },
						]) as TreeMessage,
						view,
					);
					expect(computeToolRunFrames(co.getSnapshot().items ?? [])).toEqual([
						{ key: "run:tool-call-0", start: 0, end: 4 },
					]);
					expect(geometry().slice(0, 5)).toEqual(complete);
				} finally {
					co.cancel();
				}
			});
		}
	}
	test("published action groups join across a gap repair and split at a real message", async () => {
		const search = rowWithElements(text("search", 0), [
			{ type: "web_search", query: "layout", status: "completed" },
		]) as TreeMessage;
		const gen = rowWithElements(text("gen", 1), [
			{ type: "image_generation", status: "completed", width: 320, height: 160 },
		]) as TreeMessage;
		const agent = rowWithElements(text("agent", 3), [
			{ ...messageBody(tool("agent", 3))[0], name: "Agent", inputJson: { description: "inspect" } },
		]) as TreeMessage;
		const next = tool("next", 4);
		const middle = text("answer", 2);
		const { source } = fixture(
			[search, gen, middle, agent, next],
			[search, gen, text("breaker", 2), agent, next],
		);
		const co = new PretextLayoutCoordinator();
		const snap = () => {
			const { items, index } = co.getSnapshot();
			if (!items || !index) throw new Error("missing mixed cards");
			return {
				frames: computeToolRunFrames(items).map(({ start, end }) => [start, end]),
				gaps: items.slice(1).map((_, i) => index.itemStart(i + 1) - index.itemEnd(i)),
				cards: items
					.filter((it) => it.spec.kind !== "markdown")
					.map((it) => [it.spec.key, it.measured.height, it.measured.contentWidth]),
			};
		};
		try {
			await co.load("join-mixed", { ...mobile, lod: 3 }, source);
			const before = snap();
			expect(before.frames).toEqual([
				[0, 1],
				[3, 4],
			]);
			co.removeMessages(["answer"], view);
			expect(snap()).toEqual({ frames: [[0, 3]], gaps: [0, 0, 0], cards: before.cards });
			expect(await co.historyRecovery("ready", view)).toBe(true);
			expect(ids(co)).toEqual(["search", "gen", "breaker", "agent", "next"]);
			expect(snap()).toEqual(before);
		} finally {
			co.cancel();
		}
	});
	for (const lod of [3, 4, 5] as const)
		test(`L${lod}: warm bordered cards retain the same frame and divider heights as a cold open`, async () => {
			const n = `restore-card-${lod}`;
			const build = { ...mobile, lod };
			const a = tool("A", 0),
				c = tool("C", 2);
			const { source } = fixture([a, c], [a, tool("B", 1), c]);
			const before = new PretextLayoutCoordinator();
			await before.load(n, build, source);
			const shape = (co: PretextLayoutCoordinator) =>
				co
					.getSnapshot()
					.items?.map(({ spec, measured }, i) => [
						spec.key,
						measured.height,
						co.getSnapshot().index?.itemStart(i),
					]);
			const expected = shape(before);
			before.reset();
			const co = new PretextLayoutCoordinator();
			try {
				expect(co.restore(n, build, source)).toBe(true);
				expect(shape(co)).toEqual(expected);
				await co.historyRecovery("ready", view);
				expect(ids(co)).toEqual(["A", "B", "C"]);
				const { items, index } = co.getSnapshot();
				expect(computeToolRunFrames(items ?? [])).toEqual([
					{ key: "run:tool-A", start: 0, end: 2 },
				]);
				expect(index?.itemStart(1)).toBe(index?.itemEnd(0));
				expect(index?.itemStart(2)).toBe(index?.itemEnd(1));
				for (const [key, height] of expected ?? [])
					expect(shape(co)?.find((row) => row[0] === key)?.[1]).toBe(height);
			} finally {
				co.cancel();
			}
		});
	for (const lod of [1, 2] as const) {
		test(`L${lod}: mobile single-line pitch matches cold layout on restore, repair and explicit LOD round trip`, async () => {
			const n = `row-pitch-${lod}`;
			const build = { ...mobile, lod, topPadding: 16, bottomPadding: 16 };
			const call = (id: string, name: string, file_path?: string) => ({
				...messageBody(tool(id, 0))[0],
				name,
				inputJson: file_path ? { file_path } : { command: "git status" },
			});
			const calls = rowWithElements(text("calls", 1), [
				call("one", "Bash"),
				call("two", "Grep"),
				call("three", "Bash"),
				call("tasks", "Read", "spec://tasks.json"),
				call("four", "Read", "TESTING.md"),
			]) as TreeMessage;
			const rows = [{ ...text("question", 0), role: "user" as const }, calls, text("answer", 2)];
			const { source } = fixture(rows, rows);
			const geometry = (co: PretextLayoutCoordinator) => {
				const { index, items } = co.getSnapshot();
				if (!index || !items) throw new Error("missing layout");
				const positions = items.flatMap(({ spec, measured }, i) => {
					const top = index.itemStart(i);
					if (spec.kind !== "activity-trace")
						return [{ key: spec.key, top, height: measured.height }];
					return (measured as MeasuredCollapsibleTrace).rows.map((row) => ({
						key: row.key ?? "",
						top: top + row.top,
						height: row.blockHeight,
					}));
				});
				return { total: index.totalHeight, positions };
			};
			const cold = new PretextLayoutCoordinator();
			await cold.load(n, build, source);
			const expected = geometry(cold);
			expect(expected.positions).toHaveLength(7);
			expect(expected.positions[2].top - expected.positions[1].top).toBeCloseTo(
				traceMetrics().rowHeight,
				5,
			);
			expect(expected.positions[4].height).toBeGreaterThan(traceMetrics().rowHeight);
			cold.reset();
			const co = new PretextLayoutCoordinator();
			const assertGeometry = () => {
				const actual = geometry(co);
				expect(actual.positions.map((row) => row.key)).toEqual(
					expected.positions.map((row) => row.key),
				);
				for (const [i, row] of actual.positions.entries()) {
					expect(row.top).toBeCloseTo(expected.positions[i].top, 5);
					expect(row.height).toBeCloseTo(expected.positions[i].height, 5);
				}
				expect(actual.total).toBeCloseTo(expected.total, 5);
			};
			try {
				expect(co.restore(n, build, source)).toBe(true);
				assertGeometry();
				expect(await co.historyRecovery("ready", view)).toBe(true);
				assertGeometry();
				co.rebuild({ ...build, lod: 5 });
				co.rebuild(build);
				assertGeometry();
			} finally {
				co.cancel();
			}
		});
		test(`L${lod}: a warm history keeps the finished-round fold and the last ten activity rows`, async () => {
			const n = `fold-limit-${lod}`;
			const build = { ...mobile, lod };
			const user = (seq: number) => ({
				...text(`question-${seq}`, seq),
				role: "user" as const,
				origin: "user" as const,
			});
			const run = Array.from({ length: 12 }, (_, i) => tool(`prior-${i}`, i + 1));
			const many = rowWithElements(
				text("many", 15),
				run.map((_, i) => messageBody(tool(`current-${i}`, 15))[0]),
			) as TreeMessage;
			const rows = [user(0), ...run, text("final", 13), user(14), many];
			const { source } = fixture(rows, rows);
			const snapshot = (co: PretextLayoutCoordinator) => {
				const snap = co.getSnapshot();
				const traces = (snap.items ?? [])
					.filter((row) => row.spec.kind === "activity-trace")
					.map((row) => row.measured as MeasuredCollapsibleTrace);
				return {
					headers: traces.filter((t) => t.header.visible).map((t) => t.header.count),
					toggles: traces.flatMap((t) => (t.toggle ? [t.toggle.hiddenCount] : [])),
					rows: traces.flatMap((t) => t.rows.map((r) => r.key)),
					height: Math.round((snap.index?.totalHeight ?? 0) * 100),
				};
			};
			const cold = new PretextLayoutCoordinator();
			await cold.load(n, build, source);
			const expected = snapshot(cold);
			expect(expected.headers).toHaveLength(lod === 1 ? 1 : 0);
			expect(expected.toggles).toEqual(lod === 1 ? [2] : [2, 2]);
			cold.reset();
			const co = new PretextLayoutCoordinator();
			try {
				expect(co.restore(n, build, source)).toBe(true);
				expect(snapshot(co)).toEqual(expected);
				expect(await co.historyRecovery("ready", view)).toBe(true);
				expect(snapshot(co)).toEqual(expected);
				co.rebuild({ ...build, isExpanded: () => true, showEarlier: () => true });
				expect(snapshot(co).rows).toHaveLength(24);
				co.rebuild(build);
				expect(snapshot(co)).toEqual(expected);
			} finally {
				co.cancel();
			}
		});
		test(`L${lod}: restore counts reasoning steps and exposes a permission inside the folded prefix`, async () => {
			const n = `restore-permission-${lod}`;
			const build = { ...mobile, lod };
			const thought = rowWithElements({ ...text("R", 2), model: "gpt-5" }, [
				{ type: "reasoning", id: "r", text: "**first**\n\na\n\n**second**\n\nb" },
				{ type: "reasoning", id: "s", text: "continued\n\n**third**\n\nc" },
			]) as TreeMessage;
			const rows = [
				tool("permission", 0, "pending"),
				thought,
				...Array.from({ length: 8 }, (_, i) => tool(`t-${i}`, i + 3)),
			];
			const { source } = fixture(rows, [rows[0], tool("missing", 1), ...rows.slice(1)]);
			const cold = new PretextLayoutCoordinator();
			await cold.load(n, build, source);
			const traces = (co: PretextLayoutCoordinator) =>
				co.getSnapshot().items?.map((row) => row.measured as MeasuredCollapsibleTrace) ?? [];
			const visible = (co: PretextLayoutCoordinator) =>
				traces(co).flatMap((t) => t.rows.map((r) => r.title));
			const expected = visible(cold);
			expect(expected.slice(0, 2)).toEqual(["second", "third"]);
			cold.reset();
			const co = new PretextLayoutCoordinator();
			try {
				expect(co.restore(n, build, source)).toBe(true);
				expect(traces(co)[0]?.toggle?.hiddenCount).toBe(2);
				expect(visible(co)).toEqual(expected);
				co.rebuild({ ...build, resolveHasPendingPermission: (id) => id === "permission" });
				expect(traces(co)[0].rows[0]).toMatchObject({
					key: "tool-permission",
					expanded: true,
					pinnedOpen: true,
				});
				co.rebuild(build);
				expect(visible(co)).toEqual(expected);
				// The two visible steps must stay in their original frame even
				// when a gap separates their run from the older hidden tool.
				const frames = () =>
					new Map(co.getSnapshot().items?.map((it) => [it.spec.key, it.measured.height]));
				const original = frames();
				expect(await co.historyRecovery("ready", view)).toBe(true);
				expect(ids(co)).toContain("missing");
				const repaired = frames();
				for (const [key, height] of original) expect(repaired.get(key)).toBe(height);
				expect(visible(co)).toContain("second");
				expect(visible(co)).toContain("third");
			} finally {
				co.cancel();
			}
		});
		test(`L${lod}: invisible text inside a joined thought never consumes a visible slot`, async () => {
			const n = `restore-blank-${lod}`;
			const build = { ...mobile, lod };
			const thought = rowWithElements({ ...text("thought", 0), model: "gpt-5" }, [
				{ type: "reasoning", id: "a", text: "**first**\n\na" },
				{ type: "reasoning", id: "b", text: "**second**\n\nb" },
				{ type: "text", id: "empty", text: "  \n\t " },
				{ type: "reasoning", id: "c", text: "continued" },
				{ type: "reasoning", id: "d", text: "**third**\n\nc" },
			]) as TreeMessage;
			const rows = [thought, ...Array.from({ length: 8 }, (_, i) => tool(`next-${i}`, i + 1))];
			const { source } = fixture(rows, rows);
			const snapshot = (co: PretextLayoutCoordinator) => {
				const { items, index } = co.getSnapshot();
				const traces = (items ?? []).map((it) => it.measured as MeasuredCollapsibleTrace);
				return {
					titles: traces.flatMap((t) => t.rows.map((r) => r.title)),
					hidden: traces.flatMap((t) => (t.toggle ? [t.toggle.hiddenCount] : [])),
					height: Math.round((index?.totalHeight ?? 0) * 100),
				};
			};
			const cold = new PretextLayoutCoordinator();
			await cold.load(n, build, source);
			const expected = snapshot(cold);
			expect(expected.titles.slice(0, 2)).toEqual(["second", "third"]);
			expect(expected.hidden).toEqual([1]);
			cold.reset();
			const co = new PretextLayoutCoordinator();
			try {
				expect(co.restore(n, build, source)).toBe(true);
				expect(snapshot(co)).toEqual(expected);
				expect(await co.historyRecovery("ready", view)).toBe(true);
				expect(snapshot(co)).toEqual(expected);
				co.rebuild({ ...build, showEarlier: () => true });
				expect(snapshot(co).titles).toEqual(["first", ...expected.titles]);
			} finally {
				co.cancel();
			}
		});
		for (const variant of ["plain", "prior run", "continuation", "both"] as const) {
			test(`L${lod}: a repaired card between reasoning blocks preserves visible steps (${variant})`, async () => {
				const n = `restore-split-steps-${lod}-${variant}`;
				const prior = variant === "prior run" || variant === "both";
				const continued = variant === "continuation" || variant === "both";
				const prefix = prior
					? [
							{ type: "reasoning", id: "previous", text: "**previous**\n\nintro" },
							messageBody(tool("prior", 0))[0],
						]
					: [];
				const toggle = `earlier:${prior ? 3 : 1}`;
				const build = { ...mobile, lod };
				const msg = { ...text("thought", 0), model: "gpt-5" };
				const left = { type: "reasoning", id: "r1", text: "**first**\n\na\n\n**second**\n\nb" };
				const right = {
					type: "reasoning",
					id: "r2",
					text: `${continued ? "continued\n\n" : ""}**third**\n\n${"long text ".repeat(200)}`,
					translatedText: "translation of third",
				};
				const card = {
					...messageBody(tool("between", 0))[0],
					name: "Read",
					inputJson: { file_path: "spec://tasks.json" },
				};
				const tail = Array.from({ length: 8 }, (_, i) => tool(`after-${i}`, i + 1));
				const { source } = fixture(
					[rowWithElements(msg, [...prefix, left, right]) as TreeMessage, ...tail],
					[rowWithElements(msg, [...prefix, left, card, right]) as TreeMessage, ...tail],
				);
				const cold = new PretextLayoutCoordinator();
				await cold.load(n, build, source);
				const rows = (co: PretextLayoutCoordinator) =>
					co.getSnapshot().items?.flatMap(({ spec, measured }) => {
						if (spec.kind !== "activity-trace") return [spec.key];
						const t = measured as MeasuredCollapsibleTrace;
						return [
							...(t.toggle ? [`earlier:${t.toggle.hiddenCount}`] : []),
							...t.rows.map((r) => r.title),
						];
					});
				const expected = rows(cold);
				expect(expected?.slice(0, 3)).toEqual([toggle, "second", "third"]);
				cold.reset();
				const co = new PretextLayoutCoordinator();
				const frames = () =>
					new Map(co.getSnapshot().items?.map((it) => [it.spec.key, it.measured.height]));
				try {
					expect(co.restore(n, build, source)).toBe(true);
					expect(rows(co)).toEqual(expected);
					co.rebuild({ ...build, showEarlier: () => true });
					expect(rows(co)?.filter((title) => title === "third")).toEqual(["third"]);
					co.rebuild(build);
					// The reader can already have opened the last step when repair arrives.
					const steps = () =>
						co.getSnapshot().items?.flatMap((it) =>
							it.spec.kind === "activity-trace"
								? (it.measured as MeasuredCollapsibleTrace).rows.map((row) => ({
										row,
										spec: it.spec,
									}))
								: [],
						) ?? [];
					const third = steps().find(({ row }) => row.title === "third");
					if (!third) throw new Error("missing visible third step");
					const rowKey = third.row.key;
					const preference = third.spec.textBodyPreferences?.[rowKey];
					expect(preference).toEqual({ specKey: "text-lifecycle:blk:r1", bodyKey: "seg2" });
					expect(
						steps()
							.filter(({ row }) => row.translatedRunText)
							.map(({ row }) => row.title),
					).toEqual(["third"]);
					expect(third.row.translatedRunText).toContain("translation of third");
					const opened = {
						...build,
						isRowExpanded: (key: string, row: string) => key === third.spec.key && row === rowKey,
						isTextExpanded: (key: string, bodyKey?: string) =>
							key === preference?.specKey && bodyKey === preference.bodyKey,
					};
					const expanded = () =>
						steps()
							.filter(({ row }) => row.expanded)
							.map(({ row }) => [row.title, row.body?.textPreview?.expanded]);
					co.rebuild(opened);
					expect(expanded()).toEqual([["third", true]]);
					const original = frames();
					expect(await co.historyRecovery("ready", view)).toBe(true);
					const inserted = ["tool-between", ...(continued ? ["continued"] : [])];
					expect(expanded()).toEqual([["third", true]]);
					expect(rows(co)).toEqual([toggle, "second", ...inserted, ...(expected?.slice(2) ?? [])]);
					const repaired = frames();
					for (const [key, height] of original) expect(repaired.get(key)).toBe(height);
					co.rebuild({ ...build, showEarlier: () => true });
					expect(rows(co)?.slice(0, 4 + inserted.length + (prior ? 2 : 0))).toEqual([
						toggle,
						...(prior ? ["previous", "Bash · prior"] : []),
						"first",
						"second",
						...inserted,
						"third",
					]);
				} finally {
					co.cancel();
				}
			});
		}
		for (const tailLength of [2, 8]) {
			for (const when of ["before", "after"] as const) {
				test(`L${lod}: full text selected ${when} repair survives zoom and can be closed from either LOD (tail ${tailLength})`, async () => {
					const n = `restore-zoom-${lod}-${when}-${tailLength}`;
					const msg = { ...text("thought", 0), model: "gpt-5" };
					const left = { type: "reasoning", id: "r1", text: "**first**\n\na\n\n**second**\n\nb" };
					const right = {
						type: "reasoning",
						id: "r2",
						text: `${when === "before" ? "continued\n\n" : ""}**third**\n\n${"long body ".repeat(500)}`,
					};
					const card = {
						...messageBody(tool("between", 0))[0],
						name: "Read",
						inputJson: { file_path: "spec://tasks.json" },
					};
					const tail = Array.from({ length: tailLength }, (_, i) => tool(`next-${i}`, i + 1));
					const { source } = fixture(
						[rowWithElements(msg, [left, right]) as TreeMessage, ...tail],
						[rowWithElements(msg, [left, card, right]) as TreeMessage, ...tail],
					);
					let state = createVListInteractionState(lod);
					const build = () => ({
						...mobile,
						lod: state.lod,
						expandedRows: () => [0, 1, 2],
						isRowExpanded: () => true,
						isTextExpanded: (key: string, bodyKey?: string) =>
							isVListTextExpanded(state, key, bodyKey),
					});
					const cold = new PretextLayoutCoordinator();
					await cold.load(n, build(), source);
					cold.reset();
					const co = new PretextLayoutCoordinator();
					const third = () => {
						for (const { spec, measured } of co.getSnapshot().items ?? []) {
							if (spec.kind !== "activity-trace" && spec.kind !== "reasoning-steps") continue;
							const row = (measured as MeasuredCollapsibleTrace).rows.find(
								(r) => r.title === "third",
							);
							if (row) return { spec, row };
						}
						throw new Error("missing third step");
					};
					const toggle = () => {
						const { spec, row } = third();
						const owner = resolveTextExpansionPreference(spec, row.key);
						state = setVListTextExpanded(
							state,
							spec.key,
							!isVListTextExpanded(state, owner.specKey, owner.bodyKey),
							row.key,
							owner.specKey,
							owner.bodyKey ?? null,
						);
						co.rebuild(build());
					};
					const check = (level: 1 | 2 | 5, expected: boolean) => {
						state = resetVListInteractionStateForLod(state, level);
						co.rebuild(build());
						expect(third().row.body?.textPreview?.expanded, `L${level}`).toBe(expected);
					};
					try {
						expect(co.restore(n, build(), source)).toBe(true);
						if (when === "before") toggle();
						expect(await co.historyRecovery("ready", view)).toBe(true);
						if (when === "after") toggle();
						check(lod, true);
						check(5, true);
						toggle();
						check(lod, false);
						check(5, false);
						toggle();
						check(lod, true);
						toggle();
						check(5, false);
					} finally {
						co.cancel();
					}
				});
			}
		}
		test(`L${lod}: newly published single-line activity keeps the same pitch across batches`, async () => {
			const co = new PretextLayoutCoordinator();
			const a = tool("a", 0),
				b = tool("b", 1),
				c = tool("c", 2);
			const { source } = fixture([a], [a, b, c]);
			const build = { ...mobile, lod };
			await co.load(`pitch-live-${lod}`, build, source);
			const old = co.getSnapshot().items?.[0].measured.height;
			try {
				expect(co.appendMessage(b, view)).toBe(true);
				expect(co.setStreamingMessage({ ...c, id: "__streaming__" }, view)).toBe(true);
				const { index, items } = co.getSnapshot();
				expect(items).toHaveLength(3);
				expect(items?.[0].measured.height).toBe(old);
				for (let i = 1; i < 3; i++)
					expect((index?.itemStart(i) ?? 0) - (index?.itemStart(i - 1) ?? 0)).toBeCloseTo(
						traceMetrics().rowHeight,
						5,
					);
			} finally {
				co.cancel();
			}
		});
	}
	test("a warm incomplete trace cannot shrink an existing L1/L2 frame on repair", async () => {
		for (const lod of [1, 2] as const) {
			const n = `warm-trace-${lod}`;
			const a = tool("A", 0),
				b = tool("B", 1),
				c = tool("C", 2);
			const { source } = fixture([a, c], [a, b, c]);
			const before = new PretextLayoutCoordinator();
			await before.load(n, { ...options, lod }, source);
			before.reset();
			const co = new PretextLayoutCoordinator();
			co.restore(n, { ...options, lod }, source);
			const frames = () =>
				new Map(co.getSnapshot().items?.map((i) => [i.spec.key, i.measured.height]));
			const original = frames();
			expect(original.size).toBe(2);
			await co.historyRecovery("ready", view);
			expect(ids(co)).toEqual(["A", "B", "C"]);
			for (const [key, height] of original) expect(frames().get(key)).toBe(height);
			co.cancel();
		}
	});
});
