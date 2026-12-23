import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { clearToken, setToken } from "@frontend/lib/api/client";
import type { PretextDocumentPageResult, TreeMessage } from "@frontend/lib/api/types";
import { messageBody, rowWithElements } from "@shared/narrator-blocks/message-blocks";
import { restorePretextLayoutAnchor } from "@shared/pretext-layout";
import type { MessageSegmentationCache } from "../message/message-segments";
import type { NarratorMsg } from "../narrator-panel-types";
import { installCanvasStub } from "./measure/test-canvas-stub";
import { peekCachedPretextDocument } from "./pretext-document-cache";
import type { PretextDocumentInput } from "./pretext-document-loader";
import { captureCoordinatorAnchor, PretextLayoutCoordinator } from "./pretext-layout-coordinator";
import type { StreamingBlockCache } from "./streaming-block-cache";

const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
beforeAll(() => {
	installCanvasStub();
	if (!previousStorage) {
		const values = new Map<string, string>();
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: {
				getItem: (key: string) => values.get(key) ?? null,
				setItem: (key: string, value: string) => {
					values.set(key, value);
				},
				removeItem: (key: string) => {
					values.delete(key);
				},
			},
		});
	}
});
afterAll(() => {
	if (!previousStorage) Reflect.deleteProperty(globalThis, "localStorage");
});

function message(seq: number, text: string): TreeMessage {
	return rowWithElements(
		{
			id: `m-${seq}`,
			narratorId: "n1",
			parentToolUseId: null,
			role: "assistant",
			contentText: text,
			toolCalls: [],
			createdAt: "2026-07-23T00:00:00.000Z",
			seq,
		},
		[{ type: "text", text }],
	) as TreeMessage;
}

function page(): PretextDocumentPageResult {
	return {
		messages: [message(0, "one"), message(1, "two")],
		minSeq: 0,
		maxSeq: 1,
		hasNext: false,
		hasPrev: false,
		messageVersion: 3,
	};
}

const buildOptions = {
	lod: 5 as const,
	widthBucket: "860",
	contentWidth: 860,
	viewportHeight: 720,
	topPadding: 16,
	bottomPadding: 16,
	gap: 4,
};

/** Labels the adapter composes the compact marker's single line from. */
const COMPACT_LABELS = {
	compacting: "Compacting context…",
	compacted: "Context compacted",
	compactFailed: "Compact failed",
	compactOutputChars: "{count} chars",
	compactThinking: "thinking",
	compactThinkingChars: "{count} chars",
};

const compactBuildOptions = { ...buildOptions, labels: COMPACT_LABELS };

describe("PretextLayoutCoordinator", () => {
	it("publishes exactly once for a complete catch-up and never commits a rejected prefix", async () => {
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load("atomic-batch", buildOptions, { fetchPage: async () => page() });
		const view = () => ({ scrollTop: 0, viewportHeight: 720, pinnedToBottom: true });
		const before = coordinator.getSnapshot();
		let commits = 0;
		coordinator.subscribe(() => commits++);
		expect(
			coordinator.applyCatchUp([message(2, "valid"), { ...message(3, "conflict"), seq: 1 }], view),
		).toBe(false);
		expect(coordinator.getSnapshot()).toBe(before);
		expect(commits).toBe(0);
		const rows = Array.from({ length: 200 }, (_, i) => message(i + 2, `new ${i}`));
		expect(coordinator.applyCatchUp(rows, view)).toBe(true);
		expect(commits).toBe(1);
		expect(coordinator.getSnapshot().input?.messages).toHaveLength(202);
		expect(coordinator.getSnapshot().input?.newestLoadedSeq).toBe(201);
		expect(coordinator.applyCatchUp(rows, view)).toBe(true);
		expect(commits).toBe(1);
	});

	it("waits for warm revalidation, does not retry a failed fill cursor, and still accepts manual retry", async () => {
		const coordinator = new PretextLayoutCoordinator();
		let older = 0;
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const view = () => ({ scrollTop: 0, viewportHeight: 720, pinnedToBottom: true });
		const tail = { ...page(), messages: [message(1, "one")], minSeq: 1, hasPrev: true };
		await coordinator.load("warm-fill", buildOptions, {
			locateMessage: async () => ({ seq: 1 }),
			fetchPage: async (_id, opts) => {
				if (opts.beforeSeq !== undefined) {
					if (++older === 1) throw new Error("offline");
					return { ...page(), maxSeq: 0, messages: [message(0, "zero")], hasNext: true };
				}
				if (opts.afterSeq !== undefined) await gate;
				return tail;
			},
		});
		const refresh = coordinator.refreshCurrentWindow(view);
		const fill = coordinator
			.loadOlder(buildOptions, view, undefined, true)
			.catch((error: Error) => error.message);
		expect(older).toBe(0);
		release();
		expect(await refresh).toBe(true);
		expect(await fill).toBe("offline");
		expect(await coordinator.loadOlder(buildOptions, view, undefined, true)).toBe(0);
		expect(older).toBe(1);
		expect(await coordinator.loadOlder(buildOptions, view)).toBe(1);
		expect(older).toBe(2);
	});

	it("uses a persisted receipt on first paint but never shrinks a committed question for a late answer", async () => {
		const options = { ...buildOptions, resolveToolCategory: () => "ask" };
		const call = {
			id: "ask-row",
			toolUseId: "ask",
			toolName: "AskUserQuestion",
			status: "success",
			inputJson: {
				async: true,
				questions: [{ header: "Choose", options: [{ header: "A" }, { header: "B" }] }],
			},
			outputJson: "Submitted (id: q)",
		};
		const ask = rowWithElements({ ...message(0, ""), toolCalls: [call] }, [
			{
				type: "tool_use",
				name: call.toolName,
				tcId: call.id,
				id: call.toolUseId,
				status: call.status,
				inputJson: call.inputJson,
				outputJson: call.outputJson,
			},
		]) as unknown as TreeMessage;
		const next = message(1, "Next");
		const answer = rowWithElements({ ...message(2, "Answered"), role: "user" }, [
			{
				type: "text",
				text: "Answered",
				body: { kind: "asyncQuestionAnswers", questionId: "q", outcome: "answered", items: [] },
			},
		]) as unknown as TreeMessage;
		const load = async (messages: TreeMessage[]) => {
			const coordinator = new PretextLayoutCoordinator();
			await coordinator.load("n1", options, {
				fetchPage: async () => ({ ...page(), messages, maxSeq: messages.length - 1 }),
			});
			return coordinator;
		};
		const geometry = (c: PretextLayoutCoordinator) => {
			const { items, index } = c.getSnapshot();
			const i = items!.findIndex((item) => item.spec.key === "tool-ask");
			expect(i).toBeGreaterThanOrEqual(0);
			return { height: items![i].measured.height, next: index!.itemStart(i + 1) };
		};
		const live = await load([ask, next]);
		const initial = geometry(live);
		expect(
			live.applyCatchUp([answer], () => ({
				scrollTop: 0,
				viewportHeight: 720,
				pinnedToBottom: false,
			})),
		).toBe(true);
		expect(geometry(live)).toEqual(initial);
		live.rebuild(options);
		expect(geometry(live)).toEqual(initial);
		const historical = geometry(await load([ask, next, answer]));
		expect(historical.height).toBeLessThan(initial.height);
		expect(historical.next).toBeLessThan(initial.next);
	});
	for (const lod of [1, 2, 3, 4, 5] as const) {
		it(`checks every committed prefix frame, not scroll correction, at L${lod}`, async () => {
			const { measureCache } = await import("./measure-cache");
			const { recentRunSegmentMessageIds } = await import("../trace/run-segments");
			const coordinator = new PretextLayoutCoordinator();
			const view = () => ({ scrollTop: 0, viewportHeight: 750, pinnedToBottom: false });
			const tool = (seq: number, name: string, inputJson: unknown) =>
				rowWithElements(message(seq, ""), [
					{
						type: "tool_use",
						id: `tool-${seq}`,
						tcId: `call-${seq}`,
						name,
						status: "success",
						inputJson,
						outputJson: { _text: "ok" },
					},
				]) as TreeMessage;
			const user = (seq: number) => ({ ...message(seq, "question"), role: "user" as const });
			const rows = [
				user(0),
				tool(1, "Bash", { command: "pwd" }),
				tool(2, "AskUserQuestion", {
					async: true,
					questions: [{ header: "name", description: "name?", options: [] }],
				}),
				tool(3, "Write", {
					file_path: "spec://tasks.json",
					content: '{"tasks":[{"text":"Task","status":"doing"}]}',
				}),
				message(4, "next"),
			];
			const options = {
				...buildOptions,
				lod,
				viewportHeight: 749,
				compactAuxiliaryContent: true,
				isRowExpanded: () => true,
				resolveToolCategory: (name: string) =>
					name === "Bash" ? "bash" : name === "Write" ? "file" : "ask",
				resolveRecentMessageIds: (messages: readonly NarratorMsg[]) =>
					recentRunSegmentMessageIds([...messages], 2),
			};
			await coordinator.load(`guard-${lod}`, options, {
				fetchPage: async () => ({ ...page(), messages: rows, maxSeq: 4 }),
			});
			const count = coordinator.getSnapshot().items?.length ?? 0;
			expect(count).toBeGreaterThanOrEqual(4);
			const geometry = () => {
				const { items, index } = coordinator.getSnapshot();
				if (!items || !index) throw new Error("missing committed geometry");
				return items.slice(0, count).map(({ spec, measured }, i) => ({
					key: spec.key,
					kind: spec.kind,
					height: measured.height,
					start: index.itemStart(i),
					end: index.itemEnd(i),
					next: i + 1 < count ? index.itemStart(i + 1) : null,
				}));
			};
			const first = geometry();
			const frames: ReturnType<typeof geometry>[] = [];
			const unsubscribe = coordinator.subscribe(() => {
				if (coordinator.getSnapshot().status === "ready") frames.push(geometry());
			});
			coordinator.setStreamingMessage({ ...message(5, "live"), id: "__streaming__" }, view);
			coordinator.setStreamingMessage(null, view);
			expect(
				coordinator.applyCatchUp(
					[
						user(5),
						tool(6, "Bash", { command: "date" }),
						user(7),
						tool(8, "Bash", { command: "ls" }),
					],
					view,
				),
			).toBe(true);
			coordinator.rebuild({
				...options,
				viewportHeight: 750,
				pinLatestSpecTasks: false,
				resolveQuestionStatus: (_, pk) => (pk === "other-call" ? "answered" : "open"),
			});
			measureCache.clear();
			coordinator.rebuild(options);
			unsubscribe();
			expect(frames).toHaveLength(5);
			for (const frame of frames) expect(frame).toEqual(first);
			const at = first.findIndex((item) => item.key === "tool-tool-2");
			expect(at).toBeGreaterThanOrEqual(0);
			const next = first[at + 1];
			const decided = coordinator.rebuild(
				{
					...options,
					resolveQuestionStatus: (_, pk) => (pk === "call-2" ? "answered" : undefined),
				},
				{ kind: "item", itemKey: next.key, offsetWithinItem: 3, fallbackIndex: at + 1 },
				100,
			);
			const after = geometry();
			expect(after.map((item) => item.key)).toEqual(first.map((item) => item.key));
			expect(after[at].height).toBeLessThan(first[at].height / 2);
			expect(after.filter((item, i) => item.height !== first[i].height)).toEqual([after[at]]);
			expect(decided.scrollTop).toBe(after[at + 1].start + 3);
			coordinator.rebuild(options);
			expect(geometry()).toEqual(first);
		});
	}

	it.each([1, 5] as const)(
		"L%i keeps an already opened Agent prompt stable across projection changes",
		async (lod) => {
			const build = { ...buildOptions, lod, isExpanded: () => true, isPromptOpen: () => true };
			const tool = (prompt: unknown, status = "running") =>
				rowWithElements({ ...message(0, ""), bodyRevision: 7 }, [
					{
						type: "tool_use",
						id: "ag",
						tcId: "pk-ag",
						executionAttempt: 1,
						name: "Agent",
						status,
						inputJson: { description: "Inspect", prompt },
					},
				]) as TreeMessage;
			const full = "A fixed instruction";
			const cut = { _truncated: true, preview: "A fixed", fullLength: full.length };
			const view = () => ({ scrollTop: 0, viewportHeight: 720, pinnedToBottom: false });
			for (const [initial, incoming] of [
				[full, cut],
				[cut, full],
			]) {
				const coordinator = new PretextLayoutCoordinator();
				await coordinator.load(`agent-${lod}`, build, {
					fetchPage: async () => ({ ...page(), messages: [tool(initial), message(1, "next")] }),
				});
				const geometry = () => {
					const { index, items } = coordinator.getSnapshot();
					expect(items?.[0]?.spec.kind).toBe("subagent-card");
					return [index!.itemEnd(0), index!.itemStart(1)];
				};
				const before = geometry();
				expect(coordinator.upsertMessage(tool(incoming, "success"), view)).toBe(true);
				expect(geometry()).toEqual(before);
				const measured = coordinator.getSnapshot().items![0]!
					.measured as import("./measure/measure-subagent").MeasuredSubagent;
				expect(measured.promptMeasured?.model.text).toBe(
					typeof incoming === "string" ? full : cut.preview,
				);
				coordinator.rebuild(build);
				expect(geometry()).toEqual(before);
				coordinator.rebuild({ ...build, isPromptOpen: () => false });
				const closed = coordinator.getSnapshot().items![0]!
					.measured as import("./measure/measure-subagent").MeasuredSubagent;
				expect(closed.recentCallsHeight).toBeGreaterThan(0);
				expect(closed.promptBlockHeight).toBe(0);
				expect(geometry()[0]).toBeCloseTo(
					before[0] - measured.promptBlockHeight + closed.recentCallsHeight,
					5,
				);
			}
		},
	);
	for (const lod of [2, 5] as const) {
		it(`keeps the same terminal tool viewport across bounded REST and WS packets at L${lod}`, async () => {
			const { projectToolIO } = await import("@shared/pretext-layout/tool-io-projection");
			const build = {
				...buildOptions,
				lod,
				contentWidth: 2600,
				widthBucket: "2600",
				resolveToolCategory: () => "bash",
				isRowExpanded: () => true,
			};
			const tool = (output: unknown, budget: number, attempt = 1) =>
				rowWithElements({ ...message(0, ""), bodyRevision: 7 }, [
					{
						type: "tool_use",
						id: "bash-1",
						tcId: `ledger-${attempt}`,
						executionAttempt: attempt,
						name: "Bash",
						status: "success",
						inputJson: { command: "pwd" },
						outputJson: projectToolIO(output, { leafBudget: budget, markdownBudget: budget }),
					},
				]) as TreeMessage;
			const result = { _text: "abc".repeat(680) };
			const canonical = tool(result, 8192);
			const live = tool(result, 2000);
			const view = () => ({ scrollTop: 0, viewportHeight: 720, pinnedToBottom: false });
			const run = async (initial: TreeMessage, incoming: TreeMessage, fresh = canonical) => {
				const coordinator = new PretextLayoutCoordinator();
				const nextPage = (first: TreeMessage) => ({
					...page(),
					messages: [first, message(1, "next")],
				});
				await coordinator.load(`projection-${lod}`, build, {
					locateMessage: async () => ({ seq: 0 }),
					fetchPage: async (_id, opts) => nextPage(opts.afterSeq == null ? initial : fresh),
				});
				const geometry = () => {
					const index = coordinator.getSnapshot().index;
					if (!index || index.itemStarts.length !== 2) throw new Error("missing tool or neighbour");
					return [index.itemEnd(0), index.itemStart(1)];
				};
				const before = geometry();
				expect(before[0]).toBeGreaterThan(90);
				expect(coordinator.upsertMessage(incoming, view)).toBe(true);
				expect(geometry()).toEqual(before);
				expect(await coordinator.refreshCurrentWindow(view)).toBe(true);
				expect(geometry()).toEqual(before);
				expect(coordinator.getSnapshot().input?.messages[0]).toEqual(fresh);
				coordinator.rebuild(build);
				expect(geometry()).toEqual(before);
				return before[0];
			};
			const compact = await run(canonical, live);
			const reserved = await run(live, canonical);
			// The first cold frame also agrees across REST and ordinary WS.
			expect(reserved).toBe(compact);
			const note = { _text: "ok", _metadata: { note: "x".repeat(2100) } };
			const short = tool(note, 8192);
			expect(await run(tool(note, 2000), short, short)).toBeLessThan(compact);
			// Older peers and restricted transports may supply even shorter
			// previews. Neither replay direction may resize a published card.
			const mediumText = { _text: "a longer result".repeat(12) };
			const narrow = tool(mediumText, 16);
			const ordinary = tool(mediumText, 8192);
			const natural = await run(ordinary, narrow, ordinary);
			expect(await run(narrow, ordinary, ordinary)).toBeGreaterThan(natural);
		});
	}

	it("shares one canonical refresh between warm and Ask-in-Passing consumers", async () => {
		const coordinator = new PretextLayoutCoordinator();
		let release = () => {};
		let queries = 0;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		await coordinator.load("refresh-shared", buildOptions, {
			locateMessage: async () => ({ seq: 0 }),
			fetchPage: async (_id, options) => {
				if (options.afterSeq === undefined) return page();
				queries++;
				await gate;
				return { ...page(), messageVersion: 4 };
			},
		});
		const view = () => ({ scrollTop: 0, viewportHeight: 720, pinnedToBottom: true });
		const first = coordinator.refreshCurrentWindow(view);
		expect(coordinator.refreshAskInPassing(view)).toBe(first);
		release();
		expect(await first).toBe(true);
		expect(queries).toBe(1);
		expect(coordinator.getSnapshot().input?.messageVersion).toBe(4);
	});

	for (const boundary of ["reset", "cancel", "structure", "narrator", "session"] as const) {
		it(`${boundary} cancels canonical transport and rejects a late commit`, async () => {
			if (boundary === "session") setToken("canonical-window-first-principal");
			const coordinator = new PretextLayoutCoordinator();
			let release = () => {};
			let started = () => {};
			let signal: AbortSignal | undefined;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const opened = new Promise<void>((resolve) => {
				started = resolve;
			});
			await coordinator.load(`refresh-${boundary}`, buildOptions, {
				locateMessage: async () => ({ seq: 0 }),
				fetchPage: async (_id, options) => {
					if (options.afterSeq === undefined) return page();
					signal = options.signal;
					started();
					await gate;
					return { ...page(), messageVersion: 999 };
				},
			});
			const outcome = coordinator
				.refreshCurrentWindow(() => ({ scrollTop: 0, viewportHeight: 720, pinnedToBottom: true }))
				.catch((error: Error) => error);
			await opened;
			expect(signal?.aborted).toBe(false);
			if (boundary === "reset") coordinator.reset();
			if (boundary === "cancel") coordinator.cancel();
			if (boundary === "structure") coordinator.removeMessages(["m-0"]);
			if (boundary === "narrator")
				await coordinator.load("replacement-scope", buildOptions, {
					fetchPage: async () => ({ ...page(), messageVersion: 12 }),
				});
			if (boundary === "session") setToken("canonical-window-second-principal");
			expect(signal?.aborted).toBe(true);
			expect(((await outcome) as Error).name).toBe("AbortError");
			release();
			for (let turn = 0; turn < 6; turn++) await Promise.resolve();
			expect(coordinator.getSnapshot().input?.messageVersion).not.toBe(999);
			if (boundary === "narrator") expect(coordinator.getSnapshot().input?.messageVersion).toBe(12);
			if (boundary === "session") {
				coordinator.publishDocumentSnapshot();
				expect(peekCachedPretextDocument("refresh-session")).toBeNull();
				clearToken();
			}
		});
	}

	it("geometry rebuilds retarget one canonical chain with zero aborts or tail reads", async () => {
		const coordinator = new PretextLayoutCoordinator();
		let release = () => {};
		let started = () => {};
		let signal: AbortSignal | undefined;
		let queries = 0;
		let tails = 0;
		let locates = 0;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const opened = new Promise<void>((resolve) => {
			started = resolve;
		});
		await coordinator.load("geometry-canonical", buildOptions, {
			locateMessage: async () => {
				locates++;
				return { seq: 0 };
			},
			fetchPage: async (_id, opts) => {
				if (opts.afterSeq === undefined) {
					tails++;
					return page();
				}
				queries++;
				signal = opts.signal;
				started();
				await gate;
				return { ...page(), messageVersion: 4 };
			},
		});
		let view = { scrollTop: 0, viewportHeight: 60, pinnedToBottom: false };
		const refresh = coordinator.refreshCurrentWindow(() => view);
		await opened;
		const stream = { ...message(2, "still generating"), id: "__streaming__" };
		coordinator.setStreamingMessage(stream, () => view);
		expect(coordinator.refreshCurrentWindow(() => view)).toBe(refresh);
		expect(signal?.aborted).toBe(false);
		coordinator.rebuild({ ...buildOptions, contentWidth: 640, widthBucket: "640", topPadding: 80 });
		coordinator.invalidateFontDependentLayout(() => view);
		coordinator.finishResize(
			{ ...buildOptions, contentWidth: 480, widthBucket: "480", topPadding: 96 },
			view,
		);
		view = { ...view, scrollTop: 12 };
		const before = coordinator.getSnapshot();
		if (!before.index) throw new Error("missing index");
		const anchor = captureCoordinatorAnchor(before.index, view);
		expect(coordinator.refreshCurrentWindow(() => view)).toBe(refresh);
		expect(signal?.aborted).toBe(false);
		release();
		expect(await refresh).toBe(true);
		const next = coordinator.getSnapshot();
		expect(next.manifest?.widthBucket).toBe("480");
		expect(next.input?.messageVersion).toBe(4);
		expect(next.streamingMessage).toBe(stream);
		expect(next.scrollTop).toBe(
			restorePretextLayoutAnchor(anchor, before.index, view.viewportHeight),
		);
		expect({ queries, tails, locates }).toEqual({ queries: 1, tails: 1, locates: 1 });
		expect(signal?.aborted).toBe(false);
	});

	it("suspension retains window/anchor, aborts transport and resumes via host recovery only", async () => {
		const coordinator = new PretextLayoutCoordinator();
		let reads = 0;
		let signal: AbortSignal | undefined;
		let fail = false;
		const errors: unknown[] = [];
		await coordinator.load("suspended-host", buildOptions, {
			fetchPage: async () => {
				reads++;
				return { ...page(), hasPrev: true };
			},
			locateMessage: async () => {
				throw new Error("host must not locate");
			},
			refreshFailurePolicy: "retain",
			onRefreshError: (error) => errors.push(error),
			refreshWindow: async ({ window, signal: currentSignal }) => {
				signal = currentSignal;
				if (fail) throw new Error("temporary catch-up failure");
				return { ...window, messageVersion: window.messageVersion + 1 };
			},
		});
		const before = coordinator.getSnapshot();
		coordinator.setSuspended(true);
		expect(coordinator.getSnapshot().input).toBe(before.input);
		expect(coordinator.getSnapshot().index).toBe(before.index);
		expect(await coordinator.loadOlder(buildOptions)).toBe(0);
		await expect(
			coordinator.refreshCurrentWindow(() => ({
				scrollTop: 0,
				viewportHeight: 720,
				pinnedToBottom: false,
			})),
		).rejects.toMatchObject({ name: "AbortError" });
		coordinator.setSuspended(false);
		const view = () => ({ scrollTop: 0, viewportHeight: 720, pinnedToBottom: false });
		expect(await coordinator.refreshCurrentWindow(view)).toBe(true);
		expect(reads).toBe(1);
		fail = true;
		const retained = coordinator.getSnapshot();
		await expect(coordinator.refreshCurrentWindow(view)).rejects.toThrow(
			"temporary catch-up failure",
		);
		expect(coordinator.getSnapshot().input).toBe(retained.input);
		expect(coordinator.getSnapshot().index).toBe(retained.index);
		expect(coordinator.getSnapshot().status).toBe("ready");
		expect(errors).toHaveLength(1);
		expect(signal?.aborted).toBe(false);
	});

	for (const kind of ["tail", "older"] as const) {
		it(`suspension aborts a pending ${kind} HTTP and retains the prior committed window`, async () => {
			const coordinator = new PretextLayoutCoordinator();
			let signal: AbortSignal | undefined;
			let release = () => {};
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const fetchPage = async (_id: string, opts: { signal?: AbortSignal; beforeSeq?: number }) => {
				if (kind === "tail" || opts.beforeSeq !== undefined) {
					signal = opts.signal;
					await gate;
				}
				return opts.beforeSeq === undefined
					? {
							...page(),
							messages: [message(10, "ten"), message(11, "eleven")],
							minSeq: 10,
							maxSeq: 11,
							hasPrev: true,
						}
					: page();
			};
			if (kind === "older")
				await coordinator.load(`suspend-http-${kind}`, buildOptions, { fetchPage });
			const before = coordinator.getSnapshot();
			const pending = (
				kind === "tail"
					? coordinator.load(`suspend-http-${kind}`, buildOptions, { fetchPage })
					: coordinator.loadOlder(buildOptions)
			).catch((error) => error);
			for (let i = 0; i < 6; i++) await Promise.resolve();
			expect(signal?.aborted).toBe(false);
			coordinator.setSuspended(true);
			for (let i = 0; i < 6; i++) await Promise.resolve();
			expect(signal?.aborted).toBe(true);
			release();
			await pending;
			expect(coordinator.getSnapshot().input).toBe(before.input);
			expect(coordinator.getSnapshot().index).toBe(before.index);
			expect(coordinator.getSnapshot().loadingOlder).toBe(false);
		});
	}

	for (const status of [401, 403]) {
		it(`host recovery ${status} clears retained content even with retain policy`, async () => {
			const coordinator = new PretextLayoutCoordinator();
			await coordinator.load(`host-auth-${status}`, buildOptions, {
				fetchPage: async () => page(),
				refreshFailurePolicy: "retain",
				refreshWindow: async () => {
					throw Object.assign(new Error("denied"), { status });
				},
			});
			coordinator.publishDocumentSnapshot();
			await expect(
				coordinator.refreshCurrentWindow(() => ({
					scrollTop: 0,
					viewportHeight: 720,
					pinnedToBottom: false,
				})),
			).rejects.toMatchObject({ status });
			expect(coordinator.getSnapshot().input).toBeUndefined();
			expect(coordinator.getSnapshot().index).toBeUndefined();
			expect(peekCachedPretextDocument(`host-auth-${status}`)).toBeNull();
		});
	}

	it("finalizes a late deletion after async preparation, before publishing any canonical body", async () => {
		const coordinator = new PretextLayoutCoordinator();
		let deleted = false;
		let finalizations = 0;
		await coordinator.load("late-finalize", buildOptions, {
			fetchPage: async () => page(),
			refreshWindow: async (args) => ({
				...args.window,
				messages: [message(0, "STALE_BODY_TO_REMOVE"), message(1, "two")],
				messageVersion: 4,
			}),
			finalizeRefreshWindow: (window) => {
				finalizations++;
				return deleted
					? {
							...window,
							messages: window.messages.map((entry) =>
								entry.id === "m-0" ? message(0, "deleted during preparation") : entry,
							),
						}
					: window;
			},
		});
		const preparation = coordinator as unknown as {
			prepareKatex: (input: PretextDocumentInput) => Promise<void>;
		};
		const original = preparation.prepareKatex.bind(coordinator);
		let release = () => {};
		let started = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const opened = new Promise<void>((resolve) => {
			started = resolve;
		});
		preparation.prepareKatex = async (input) => {
			started();
			await gate;
			await original(input);
		};
		const committedBodies: string[] = [];
		coordinator.subscribe(() => {
			for (const entry of coordinator.getSnapshot().input?.messages ?? [])
				committedBodies.push(entry.contentText ?? "");
		});
		const refresh = coordinator.refreshCurrentWindow(() => ({
			scrollTop: 0,
			viewportHeight: 720,
			pinnedToBottom: false,
		}));
		await opened;
		expect(finalizations).toBe(0);
		deleted = true;
		release();
		expect(await refresh).toBe(true);
		expect(finalizations).toBe(1);
		expect(coordinator.getSnapshot().input?.messages[0]?.contentText).toBe(
			"deleted during preparation",
		);
		expect(committedBodies).not.toContain("STALE_BODY_TO_REMOVE");
	});

	it("a genuine structural mutation inside the final barrier still aborts canonical commit", async () => {
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load("finalize-structure", buildOptions, {
			fetchPage: async () => page(),
			refreshWindow: async ({ window }) => ({ ...window, messageVersion: 99 }),
			finalizeRefreshWindow: (window) => {
				coordinator.removeMessages(["m-0"]);
				return window;
			},
		});
		await expect(
			coordinator.refreshCurrentWindow(() => ({
				scrollTop: 0,
				viewportHeight: 720,
				pinnedToBottom: false,
			})),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(coordinator.getSnapshot().input?.messages.map((entry) => entry.id)).toEqual(["m-1"]);
		expect(coordinator.getSnapshot().input?.messageVersion).not.toBe(99);
	});

	it("an unpositioned restore never evicts a valid input or invents a one-pixel layout", async () => {
		const first = new PretextLayoutCoordinator();
		await first.load("restore-geometry", buildOptions, { fetchPage: async () => page() });
		first.publishDocumentSnapshot();
		const cached = peekCachedPretextDocument("restore-geometry");
		if (!cached) throw new Error("Expected the valid input to remain cached");
		const next = new PretextLayoutCoordinator();
		for (const width of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(next.restore("restore-geometry", { ...buildOptions, contentWidth: width })).toBe(
				false,
			);
			expect(next.getSnapshot().status).toBe("idle");
			expect(next.getSnapshot().index).toBeUndefined();
			expect(peekCachedPretextDocument("restore-geometry")).toBe(cached);
		}
		expect(next.restore("restore-geometry", buildOptions)).toBe(true);
		expect(next.getSnapshot().input).toBe(cached);
		expect(next.getSnapshot().index).toBeDefined();
	});

	it("keeps the old document unavailable until the complete input is laid out", async () => {
		const coordinator = new PretextLayoutCoordinator();
		const states: string[] = [];
		coordinator.subscribe(() => states.push(coordinator.getSnapshot().status));
		const result = await coordinator.load("n1", buildOptions, {
			fetchPage: async () => page(),
		});
		expect(result.status).toBe("ready");
		expect(result.index?.totalHeight).toBeGreaterThan(32);
		expect(result.items ?? []).toHaveLength(result.manifest?.items.length ?? 0);
		expect((result.items ?? []).map((item) => item.measured.height)).toEqual(
			result.manifest?.items.map((item) => item.height) ?? [],
		);
		expect(states).toEqual(["loading", "ready"]);
	});

	it("coalesces a concurrent same-narrator load into one fetch at the latest options", async () => {
		const coordinator = new PretextLayoutCoordinator();
		let fetchCount = 0;
		const gate: { release: (() => void) | null } = { release: null };
		const opened = new Promise<void>((r) => {
			gate.release = r;
		});
		const fetchPage = async () => {
			fetchCount++;
			await opened; // hold the fetch open so both load() calls overlap
			return page();
		};
		// First load (e.g. mount at default width) starts the fetch.
		const p1 = coordinator.load("n1", buildOptions, { fetchPage }, undefined, 600);
		// A build-option change (e.g. ResizeObserver updates width/height) re-runs the
		// effect while the fetch is in flight. It must NOT start a second fetch.
		const wideOptions = { ...buildOptions, widthBucket: "1200", contentWidth: 1200 };
		const p2 = coordinator.load("n1", wideOptions, { fetchPage }, undefined, 900);
		gate.release?.();
		await Promise.all([p1, p2]);
		expect(fetchCount).toBe(1); // only one network fetch (coalesced)
		const snap = coordinator.getSnapshot();
		expect(snap.status).toBe("ready");
		// Committed at the LATEST options (the resized width), not the initial ones.
		expect(snap.manifest?.widthBucket).toBe("1200");
	});

	it("still refetches when forceReload is set even if a load is in flight", async () => {
		const coordinator = new PretextLayoutCoordinator();
		let fetchCount = 0;
		const fetchPage = async () => {
			fetchCount++;
			return page();
		};
		await coordinator.load("n1", buildOptions, { fetchPage });
		await coordinator.load("n1", buildOptions, { fetchPage }, undefined, 0, { forceReload: true });
		expect(fetchCount).toBe(2);
	});

	it("sizes the first-screen tail fetch by the initiating LOD", async () => {
		const highLod = new PretextLayoutCoordinator();
		let highLimit = 0;
		await highLod.load(
			"n1",
			{ ...buildOptions, lod: 5 },
			{
				fetchPage: async (_id, opts) => {
					highLimit = opts.limit;
					return page();
				},
			},
		);
		expect(highLimit).toBe(40); // LOD 5 → capped tail page

		const lowLod = new PretextLayoutCoordinator();
		let lowLimit = 0;
		await lowLod.load(
			"n1",
			{ ...buildOptions, lod: 2 },
			{
				fetchPage: async (_id, opts) => {
					lowLimit = opts.limit;
					return page();
				},
			},
		);
		expect(lowLimit).toBe(100); // LOD 2 → large tail page (collapsed rows)
	});

	it("keeps older (reverse-scroll) pages at pageSize, not the first-screen size", async () => {
		const coordinator = new PretextLayoutCoordinator();
		const limits: number[] = [];
		const fetchPage = async (_id: string, opts: { beforeSeq?: number; limit: number }) => {
			limits.push(opts.limit);
			if (opts.beforeSeq == null) {
				// Tail page (LOD 5 → 40), with older history available.
				return {
					messages: [message(50, "a"), message(51, "b")],
					minSeq: 50,
					maxSeq: 51,
					hasNext: false,
					hasPrev: true,
					messageVersion: 3,
				} as PretextDocumentPageResult;
			}
			return {
				messages: [message(48, "c"), message(49, "d")],
				minSeq: 48,
				maxSeq: 49,
				hasNext: true,
				hasPrev: false,
				messageVersion: 3,
			} as PretextDocumentPageResult;
		};
		await coordinator.load("n1", { ...buildOptions, lod: 5 }, { fetchPage, pageSize: 100 });
		await coordinator.loadOlder({ ...buildOptions, lod: 5 }, () => ({
			scrollTop: 0,
			pinnedToBottom: false,
			viewportHeight: 720,
		}));
		expect(limits[0]).toBe(40); // first screen: LOD-derived
		expect(limits[1]).toBe(100); // older page: pageSize
	});

	/**
	 * The compact-marker LIVE-PATCH channel (PretextExactMessageList's
	 * `replaceOrReload`): a `message_updated` for a compact marker that
	 * `replaceMessage` declines is applied by swapping the whole message in place,
	 * deliberately holding `messageVersion` fixed (§4.5 约束 2). That makes
	 * `extractDataRevision` the ONLY key component that can move, and the channel's
	 * safety argument was "status is folded into the key".
	 *
	 * Status alone is not enough. A FAILED segment-compact marker is a system-TEXT
	 * card whose body is the error message painted as pre-wrap, so its height is a
	 * function of how that text wraps. Two `failed` updates carrying different prose
	 * share a status, and every other key component (spec.key `-sys`, width, LOD,
	 * opts, document version) is fixed — so without a text signature the second
	 * update is served the first one's height and the error is clipped.
	 *
	 * (The non-failed `compact` / `segment_compact` line is NOT at risk: its label is
	 * synthesized from status, so the text cannot move independently. This is the one
	 * flavour of marker whose body is real prose.)
	 */
	it("re-measures a compact marker whose body text changed at an UNCHANGED status", async () => {
		const coordinator = new PretextLayoutCoordinator();
		const failedMarker = (error: string): TreeMessage =>
			rowWithElements(
				{
					id: "seg-compact-1",
					narratorId: "n1",
					parentToolUseId: null,
					role: "user",
					contentText: "[Segment compact failed]",
					toolCalls: [],
					createdAt: "2026-07-23T00:00:00.000Z",
					seq: 0,
				},
				[{ type: "segment_compact", status: "failed", error, messageCount: 4 }],
			) as unknown as TreeMessage;
		// A short one-line failure, then a long one that must wrap to more lines.
		const short = "timeout";
		const long = "压缩失败，模型返回了一段很长的错误说明。".repeat(12);
		await coordinator.load("n1", compactBuildOptions, {
			fetchPage: async () => ({
				messages: [failedMarker(short)],
				minSeq: 0,
				maxSeq: 0,
				hasNext: false,
				hasPrev: false,
				messageVersion: 3,
			}),
		});
		const cardHeight = (snapshot: {
			items?: readonly { spec: { kind: string }; measured: { height: number } }[];
		}) => snapshot.items?.find((entry) => entry.spec.kind === "system-text")?.measured.height ?? 0;

		const beforeHeight = cardHeight(coordinator.getSnapshot());
		// The premise: the failed marker really does render as a text card here. A 0
		// would make the comparison below vacuous.
		expect(beforeHeight).toBeGreaterThan(0);

		// Exactly what `replaceOrReload` does for a compact marker: replace the whole
		// message through applyLivePatch, with the version untouched.
		const applied = coordinator.applyLivePatch((messages) => {
			const index = messages.findIndex((m) => m.id === "seg-compact-1");
			if (index < 0) return { messages, changed: false };
			const patched = [...messages];
			patched[index] = failedMarker(long);
			return { messages: patched, changed: true };
		});
		expect(applied).toBe(true);
		const after = coordinator.getSnapshot();
		// The version really did not move, so only the data revision could have
		// invalidated the cached height.
		expect(after.input?.messageVersion).toBe(3);
		// The regression: a stale hit returns the SHORT card's height for a body that
		// now wraps to several lines, clipping the error the reader needs to read.
		expect(cardHeight(after)).toBeGreaterThan(beforeHeight);
	});

	it("rebuilds the same document for a new LOD and returns an anchor correction", async () => {
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load("n1", buildOptions, { fetchPage: async () => page() });
		const current = coordinator.getSnapshot().index;
		if (!current) throw new Error("expected layout");
		const anchor = {
			kind: "item" as const,
			itemKey: current.manifest.items[0]?.itemKey ?? "",
			offsetWithinItem: 4,
			fallbackIndex: 0,
		};
		const rebuilt = coordinator.rebuild({ ...buildOptions, lod: 2 }, anchor, 720);
		expect(rebuilt.status).toBe("ready");
		if (!rebuilt.index || !rebuilt.manifest) throw new Error("expected rebuilt layout");
		expect(rebuilt.scrollTop).toBe(rebuilt.index.itemStart(0) + 4);
		expect(rebuilt.scrollTopAnchorKind).toBe("item");
		expect(rebuilt.manifest.lod).toBe(2);
	});

	it("anchors an LOD rebuild on the gesture focus point, not the viewport top", async () => {
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load("n1", buildOptions, { fetchPage: async () => page() });
		const current = coordinator.getSnapshot().index;
		if (!current) throw new Error("expected layout");
		// Reader is at the very top; the pointer is over the SECOND item.
		const scrollTop = current.itemStart(0);
		const focusOffset = current.itemStart(1) + 3;
		const viewportOffset = focusOffset - scrollTop;
		const anchor = captureCoordinatorAnchor(current, {
			scrollTop,
			viewportHeight: 720,
			pinnedToBottom: false,
			focusOffset,
		});
		const rebuilt = coordinator.rebuild({ ...buildOptions, lod: 2 }, anchor, 720);
		if (!rebuilt.index) throw new Error("expected rebuilt layout");
		// The focused content returns to the same distance below the viewport top.
		const located = rebuilt.index.itemByKey(anchor.kind === "item" ? anchor.itemKey : "");
		const targetIndex = located?.index ?? 1;
		expect(rebuilt.scrollTop).toBe(
			Math.max(0, rebuilt.index.itemStart(targetIndex) + 3 - viewportOffset),
		);
	});

	it("marks bottom corrections separately so a footer can be applied only there", async () => {
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load("n1", buildOptions, { fetchPage: async () => page() });
		const rebuilt = coordinator.rebuild(
			buildOptions,
			{ kind: "bottom", distanceFromBottom: 0 },
			720,
		);
		expect(rebuilt.scrollTopAnchorKind).toBe("bottom");
	});

	// The measure cache keys on `documentRevision`, NOT on `layoutRevision` (which
	// only reaches the manifest identity). The KaTeX revision therefore has to ride
	// on the document revision, or heights and prepared blocks measured before the
	// runtime arrived are served from cache afterwards — a display formula stays an
	// `inline` literal-text block, so the row keeps the wrong height and never
	// paints the formula.
	it("carries the KaTeX revision on the documentRevision, not just the layoutRevision", async () => {
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load("n1", buildOptions, { fetchPage: async () => page() });
		const manifest = coordinator.getSnapshot().manifest;
		if (!manifest) throw new Error("expected manifest");
		expect(String(manifest.documentRevision)).toContain("~k:");
		// The message version must remain the leading component so an edit still
		// invalidates independently of KaTeX.
		expect(String(manifest.documentRevision).startsWith(`${page().messageVersion}`)).toBe(true);
	});

	/**
	 * The FONT generation rides the document revision for the same reason the KaTeX
	 * one does, one level broader: every prepared fragment carries a pixel width
	 * baked against the then-available face, so a face swap invalidates heights on
	 * math-free documents too. Without it here the measure cache would serve the
	 * pre-swap heights while the DOM repaints with the new face.
	 */
	it("carries the font generation on the documentRevision too", async () => {
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load("n1", buildOptions, { fetchPage: async () => page() });
		const manifest = coordinator.getSnapshot().manifest;
		if (!manifest) throw new Error("expected manifest");
		expect(String(manifest.documentRevision)).toContain("~f:");
	});

	/**
	 * `reset` deliberately KEEPS the prepared-block cache.
	 *
	 * It used to drop it, to stop a long session accumulating the union of every
	 * document opened. But its keys are the body TEXT plus the KaTeX/font
	 * generations — no narrator identity — so its entries are exactly as valid after
	 * a switch as before one, and it bounds itself at
	 * `PREPARED_CACHE_CHAR_CEILING` with a bulk-clear. Dropping it on switch bought
	 * no correctness and forced the returning document to re-parse every body, which
	 * is ~94% of a full measure and the largest single cost in repainting a first
	 * screen. `measureCache` was already left alone for the same reason.
	 *
	 * The memory bound is asserted here rather than assumed, because "keep it" is
	 * only defensible while something else caps it.
	 */
	it("keeps the prepared-block cache across reset, under a bounded ceiling", async () => {
		const { getPreparedMarkdownBlocks, preparedMarkdownCacheStats, PREPARED_CACHE_CHAR_CEILING } =
			await import("@shared/pretext-layout/prepared-markdown-cache");
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load("n1", buildOptions, { fetchPage: async () => page() });
		const body = "# retained body\n\nsome prose";
		const prepared = getPreparedMarkdownBlocks(body, undefined, 0);
		expect(preparedMarkdownCacheStats().size).toBeGreaterThan(0);

		coordinator.reset();
		expect(coordinator.getSnapshot().status).toBe("idle");
		// The SAME prepared array is served after the switch: this is the reuse that
		// makes a revisit cheap, and identity proves no re-parse happened.
		expect(getPreparedMarkdownBlocks(body, undefined, 0)).toBe(prepared);
		expect(preparedMarkdownCacheStats().chars).toBeLessThanOrEqual(PREPARED_CACHE_CHAR_CEILING);
	});

	/**
	 * A switch publishes the outgoing window so the next mount can adopt it, which
	 * is what turns a revisit from "refetch 283KB-1.3MB + cold measure" into a
	 * synchronous commit. Without the publish in `reset`, the route's
	 * `key={narratorId}` teardown loses the document before anything can cache it.
	 */
	it("publishes the document on reset so a later restore can adopt it", async () => {
		const { clearPretextDocumentCache, peekCachedPretextDocument } =
			await import("./pretext-document-cache");
		clearPretextDocumentCache();
		try {
			const coordinator = new PretextLayoutCoordinator();
			await coordinator.load("n1", buildOptions, { fetchPage: async () => page() });
			const loaded = coordinator.getSnapshot().input;
			if (!loaded) throw new Error("expected a loaded document");

			coordinator.reset();
			expect(peekCachedPretextDocument("n1")).toBe(loaded);

			// And a fresh coordinator adopts it without any transport at all: the
			// fetchPage below would throw if the restore path touched the network.
			const revisit = new PretextLayoutCoordinator();
			expect(
				revisit.restore("n1", buildOptions, {
					fetchPage: async () => {
						throw new Error("restore must not fetch");
					},
				}),
			).toBe(true);
			expect(revisit.getSnapshot().status).toBe("ready");
			expect(revisit.getSnapshot().index).toBeDefined();
			expect(revisit.getSnapshot().input?.messages.length).toBe(loaded?.messages.length);
		} finally {
			clearPretextDocumentCache();
		}
	});

	it("restore reports false for a narrator with nothing cached", async () => {
		const { clearPretextDocumentCache } = await import("./pretext-document-cache");
		clearPretextDocumentCache();
		const coordinator = new PretextLayoutCoordinator();
		expect(coordinator.restore("never-seen", buildOptions)).toBe(false);
		expect(coordinator.getSnapshot().status).toBe("idle");
	});

	it("drops both caches and rebuilds when the font generation moves", async () => {
		const { getPreparedMarkdownBlocks } =
			await import("@shared/pretext-layout/prepared-markdown-cache");
		const { measureCache } = await import("./measure-cache");
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load("n1", buildOptions, { fetchPage: async () => page() });
		const body = "# body\n\nprose";
		const stalePrepared = getPreparedMarkdownBlocks(body, undefined, 0);
		expect(getPreparedMarkdownBlocks(body, undefined, 0)).toBe(stalePrepared);
		expect(measureCache.size).toBeGreaterThan(0);

		expect(coordinator.invalidateFontDependentLayout()).toBe(true);
		// The stale handles carry the OLD face's baked widths, so that exact array may
		// never be served again. (Both caches are repopulated by the rebuild this
		// triggers, so a size check would just observe the new generation's entries.)
		expect(getPreparedMarkdownBlocks(body, undefined, 0)).not.toBe(stalePrepared);
		expect(coordinator.getSnapshot().status).toBe("ready");
		expect(coordinator.getSnapshot().index).toBeDefined();
	});

	it("no-ops the font invalidation before the first commit", () => {
		const coordinator = new PretextLayoutCoordinator();
		expect(coordinator.invalidateFontDependentLayout()).toBe(false);
	});

	it("clamps a non-bottom anchor when the anchored item becomes shorter", async () => {
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load("n1", buildOptions, { fetchPage: async () => page() });
		const current = coordinator.getSnapshot().index;
		if (!current) throw new Error("expected layout");
		const rebuilt = coordinator.rebuild(
			buildOptions,
			{
				kind: "item",
				itemKey: current.manifest.items[0]?.itemKey ?? "",
				offsetWithinItem: Number.MAX_SAFE_INTEGER,
				fallbackIndex: 0,
			},
			720,
		);
		if (!rebuilt.index) throw new Error("expected rebuilt layout");
		expect(rebuilt.scrollTop).toBe(rebuilt.index.itemEnd(0));
	});

	it("loads the tail first, then prepends older pages while pinning the visible top item", async () => {
		const coordinator = new PretextLayoutCoordinator();
		const fetchPage = async (
			_id: string,
			opts: { afterSeq?: number; beforeSeq?: number; limit: number },
		): Promise<PretextDocumentPageResult> => {
			if (opts.beforeSeq == null) {
				// Tail page (newest two messages) with older history available.
				return {
					messages: [message(2, "three"), message(3, "four")],
					minSeq: 2,
					maxSeq: 3,
					hasNext: false,
					hasPrev: true,
					messageVersion: 3,
				};
			}
			// One older page; nothing older remains after it.
			return {
				messages: [message(0, "one"), message(1, "two")],
				minSeq: 0,
				maxSeq: 1,
				hasNext: true,
				hasPrev: false,
				messageVersion: 3,
			};
		};

		const tail = await coordinator.load("n1", buildOptions, { fetchPage });
		expect(tail.hasPrev).toBe(true);
		expect(tail.input?.messages.map((m) => m.seq)).toEqual([2, 3]);
		const beforeIndex = coordinator.getSnapshot().index;
		if (!beforeIndex) throw new Error("expected tail index");
		const previousTotalHeight = beforeIndex.totalHeight;
		// The previously-first visible item (seq 2), which the reader is looking at.
		const anchorKey = beforeIndex.manifest.items[0]?.itemKey ?? "";
		const previousAnchorStart = beforeIndex.itemStart(0);
		// Reader is scrolled a bit into the first item (not pinned to the bottom).
		const scrollTopBefore = previousAnchorStart + 5;

		const added = await coordinator.loadOlder(buildOptions, () => ({
			scrollTop: scrollTopBefore,
			pinnedToBottom: false,
			viewportHeight: 720,
		}));
		expect(added).toBe(2);
		const snap = coordinator.getSnapshot();
		expect(snap.status).toBe("ready");
		expect(snap.hasPrev).toBe(false);
		expect(snap.loadingOlder).toBe(false);
		expect(snap.input?.messages.map((m) => m.seq)).toEqual([0, 1, 2, 3]);
		if (!snap.index) throw new Error("expected extended index");
		// Height arithmetic: the whole existing document (incl. the anchored item)
		// shifted down by exactly the prepended height. The correction preserves the
		// reader's position — scrollTop moved by the same delta.
		const heightDelta = snap.index.totalHeight - previousTotalHeight;
		expect(heightDelta).toBeGreaterThan(0);
		expect(snap.scrollTop).toBe(scrollTopBefore + heightDelta);
		expect(snap.scrollTopAnchorKind).toBe("item");
		// Cross-check against the anchored item's new position: it kept its key and
		// moved down by the same delta, so the reader still sees the same content.
		const restored = snap.index.itemByKey(anchorKey);
		expect(restored).toBeDefined();
		expect(snap.index.itemStart(restored?.index ?? 0)).toBe(previousAnchorStart + heightDelta);
		expect(snap.scrollTop).toBe(snap.index.itemStart(restored?.index ?? 0) + 5);
	});

	it("preserves the old first row's exact offset when paging inside leading padding", async () => {
		const coordinator = new PretextLayoutCoordinator();
		const build = { ...buildOptions, topPadding: 56, viewportHeight: 90 };
		const initial = await coordinator.load("partial-header", build, {
			fetchPage: async (_, opts) =>
				opts.beforeSeq == null
					? { ...page(), messages: [message(1, "detail\n\n".repeat(20))], minSeq: 1, hasPrev: true }
					: { ...page(), messages: [message(0, "first")], maxSeq: 0, hasNext: true },
		});
		const before = initial.index;
		if (!before || before.totalHeight <= build.viewportHeight)
			throw new Error("expected scrollable tail");
		const view = { scrollTop: 8.5, viewportHeight: 90, pinnedToBottom: false };
		expect(await coordinator.loadOlder(build, () => view)).toBe(1);
		const { index, scrollTop } = coordinator.getSnapshot();
		if (!index || scrollTop == null) throw new Error("missing prepend correction");
		expect(index.itemStart(1) - scrollTop).toBeCloseTo(before.itemStart(0) - view.scrollTop, 5);
		expect(index.manifest.items[1]?.height).toBe(before.manifest.items[0]?.height);
	});

	it("keeps the newest content pinned to the bottom during first-screen fill", async () => {
		const coordinator = new PretextLayoutCoordinator();
		const fetchPage = async (
			_id: string,
			opts: { beforeSeq?: number; limit: number },
		): Promise<PretextDocumentPageResult> =>
			opts.beforeSeq == null
				? {
						messages: [message(2, "three"), message(3, "four")],
						minSeq: 2,
						maxSeq: 3,
						hasNext: false,
						hasPrev: true,
						messageVersion: 3,
					}
				: {
						messages: [message(0, "one"), message(1, "two")],
						minSeq: 0,
						maxSeq: 1,
						hasNext: true,
						hasPrev: false,
						messageVersion: 3,
					};
		await coordinator.load("n1", buildOptions, { fetchPage });
		// Pinned to the bottom (short first screen): fill must keep the bottom pinned.
		const viewportHeight = 720;
		const added = await coordinator.loadOlder(buildOptions, () => ({
			scrollTop: 0,
			pinnedToBottom: true,
			viewportHeight,
		}));
		expect(added).toBe(2);
		const snap = coordinator.getSnapshot();
		if (!snap.index) throw new Error("expected extended index");
		expect(snap.scrollTopAnchorKind).toBe("bottom");
		expect(snap.scrollTop).toBe(Math.max(0, snap.index.totalHeight - viewportHeight));
	});

	it("does not fetch older pages when hasPrev is false", async () => {
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load("n1", buildOptions, { fetchPage: async () => page() });
		// hasPrev is false from page(); loadOlder must be a no-op.
		const added = await coordinator.loadOlder(buildOptions);
		expect(added).toBe(0);
	});

	// A failed upward page used to set `status: "error"`. Since loadOlder only runs
	// while the status is "ready", ONE failure permanently disabled upward paging —
	// and the reader saw no error at all, because the already-loaded canvas kept
	// rendering. History just silently stopped loading.
	it("stays usable after a failed older page and retries successfully", async () => {
		const coordinator = new PretextLayoutCoordinator();
		let failNext = true;
		const fetchPage = async (
			_id: string,
			opts: { beforeSeq?: number; limit: number },
		): Promise<PretextDocumentPageResult> => {
			if (opts.beforeSeq == null) {
				return {
					messages: [message(2, "three")],
					minSeq: 2,
					maxSeq: 2,
					hasNext: false,
					hasPrev: true,
					messageVersion: 3,
				};
			}
			if (failNext) {
				failNext = false;
				throw new Error("network hiccup");
			}
			return {
				messages: [message(1, "two")],
				minSeq: 1,
				maxSeq: 1,
				hasNext: true,
				hasPrev: false,
				messageVersion: 3,
			};
		};
		await coordinator.load("n1", buildOptions, { fetchPage });
		const view = () => ({ scrollTop: 40, pinnedToBottom: false, viewportHeight: 720 });

		await expect(coordinator.loadOlder(buildOptions, view)).rejects.toThrow("network hiccup");
		// The loaded window is untouched and still renderable, and the list is NOT
		// wedged: the status stays ready and the spinner flag is cleared.
		const afterFailure = coordinator.getSnapshot();
		expect(afterFailure.status).toBe("ready");
		expect(afterFailure.loadingOlder).toBe(false);
		expect(afterFailure.hasPrev).toBe(true);
		expect(afterFailure.items?.length).toBeGreaterThan(0);

		// The next upward gesture retries and succeeds.
		expect(await coordinator.loadOlder(buildOptions, view)).toBe(1);
		expect(coordinator.getSnapshot().status).toBe("ready");
	});

	// A second caller used to be told "0 prepended" while a page was in flight. That
	// is fine for the scroll gate but wrong for the jump path, which pages upward in
	// a loop and reads the count to decide whether to page again: a premature 0 ends
	// the jump one page short of its target, so the search hit never appears.
	it("joins an in-flight older page instead of reporting nothing prepended", async () => {
		const coordinator = new PretextLayoutCoordinator();
		const olderGate: { release: (() => void) | null } = { release: null };
		let olderFetches = 0;
		const fetchPage = async (
			_id: string,
			opts: { beforeSeq?: number; limit: number },
		): Promise<PretextDocumentPageResult> => {
			if (opts.beforeSeq == null) {
				return {
					messages: [message(2, "three")],
					minSeq: 2,
					maxSeq: 2,
					hasNext: false,
					hasPrev: true,
					messageVersion: 3,
				};
			}
			olderFetches++;
			await new Promise<void>((resolve) => {
				olderGate.release = resolve;
			});
			return {
				messages: [message(1, "two")],
				minSeq: 1,
				maxSeq: 1,
				hasNext: true,
				hasPrev: false,
				messageVersion: 3,
			};
		};
		await coordinator.load("n1", buildOptions, { fetchPage });
		const view = () => ({ scrollTop: 40, pinnedToBottom: false, viewportHeight: 720 });

		const first = coordinator.loadOlder(buildOptions, view);
		const joined = coordinator.loadOlder(buildOptions, view);
		olderGate.release?.();
		// Both see the same prepended count, from a SINGLE request.
		expect(await first).toBe(1);
		expect(await joined).toBe(1);
		expect(olderFetches).toBe(1);
		expect(coordinator.getSnapshot().input?.messages.map((m) => m.seq)).toEqual([1, 2]);
	});

	it("clears the loadingOlder flag even when a rebuild bumps the generation mid-fetch", async () => {
		const coordinator = new PretextLayoutCoordinator();
		const olderGate: { release: (() => void) | null } = { release: null };
		const fetchPage = async (
			_id: string,
			opts: { beforeSeq?: number; limit: number },
		): Promise<PretextDocumentPageResult> => {
			if (opts.beforeSeq == null) {
				return {
					messages: [message(2, "three")],
					minSeq: 2,
					maxSeq: 2,
					hasNext: false,
					hasPrev: true,
					messageVersion: 3,
				};
			}
			await new Promise<void>((resolve) => {
				olderGate.release = resolve;
			});
			return {
				messages: [message(1, "two")],
				minSeq: 1,
				maxSeq: 1,
				hasNext: true,
				hasPrev: false,
				messageVersion: 3,
			};
		};
		await coordinator.load("n1", buildOptions, { fetchPage });
		const older = coordinator.loadOlder(buildOptions);
		// A concurrent LOD rebuild bumps the generation and commits a snapshot while
		// the older-page fetch is still pending (captures loadingOlder=true).
		coordinator.rebuild({ ...buildOptions, lod: 2 }, undefined, 720);
		expect(coordinator.getSnapshot().loadingOlder).toBe(true);
		olderGate.release?.();
		await older;
		// The stale older fetch is discarded (generation moved on) but the spinner
		// flag must not stay stuck on.
		expect(coordinator.getSnapshot().loadingOlder).toBe(false);
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// Live lifecycle patches (tool completion / reflection resolution)
// ─────────────────────────────────────────────────────────────────────────────

/** An assistant message with one tool call, enriched exactly as the API does. */
function toolMessage(seq: number, toolUseId: string, status: string): TreeMessage {
	return rowWithElements(
		{
			id: `m-${seq}`,
			narratorId: "n1",
			parentToolUseId: null,
			role: "assistant",
			contentText: null,
			toolCalls: [
				{
					id: `tc-${toolUseId}`,
					narratorId: "n1",
					messageId: `m-${seq}`,
					toolUseId,
					toolName: "Bash",
					status,
					inputJson: {},
					createdAt: "2026-07-23T00:00:00.000Z",
				},
			],
			createdAt: "2026-07-23T00:00:00.000Z",
			seq,
		},
		[{ type: "tool_use", id: toolUseId, name: "Bash", input: {}, status, inputJson: {} }],
	) as unknown as TreeMessage;
}

function toolPage(status: string): PretextDocumentPageResult {
	return {
		messages: [toolMessage(0, "tu-1", status)],
		minSeq: 0,
		maxSeq: 0,
		hasNext: false,
		hasPrev: false,
		messageVersion: 7,
	};
}

function loadedToolStatus(snapshot: { input?: { messages: TreeMessage[] } }): string | undefined {
	const block = messageBody(snapshot.input?.messages[0])?.find((b) => b.type === "tool_use");
	return (block as { status?: string } | undefined)?.status;
}

describe("PretextLayoutCoordinator.applyLivePatch", () => {
	it("applies a tool status patch without a refetch and without moving messageVersion", async () => {
		const coordinator = new PretextLayoutCoordinator();
		let fetchCount = 0;
		await coordinator.load("n1", buildOptions, {
			fetchPage: async () => {
				fetchCount++;
				return toolPage("running");
			},
		});
		expect(loadedToolStatus(coordinator.getSnapshot())).toBe("running");

		const applied = coordinator.applyLivePatch((messages) => ({
			messages: messages.map((msg) =>
				rowWithElements(
					{
						...msg,
					},
					messageBody(msg).map((block) =>
						block.type === "tool_use" ? { ...block, status: "success" } : block,
					),
				),
			) as TreeMessage[],
			changed: true,
		}));

		expect(applied).toBe(true);
		const snap = coordinator.getSnapshot();
		expect(snap.status).toBe("ready");
		expect(loadedToolStatus(snap)).toBe("success");
		// The whole point: no network round-trip, and the document version is
		// untouched so upward pagination and the measure cache stay coherent.
		expect(fetchCount).toBe(1);
		expect(snap.input?.messageVersion).toBe(7);
		expect(snap.input?.messages).toHaveLength(1);
	});

	it("skips the rebuild entirely when the patch reports no change", async () => {
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load("n1", buildOptions, { fetchPage: async () => toolPage("running") });
		const before = coordinator.getSnapshot();
		let emits = 0;
		coordinator.subscribe(() => emits++);

		const applied = coordinator.applyLivePatch((messages) => ({
			messages: messages as TreeMessage[],
			changed: false,
		}));

		expect(applied).toBe(false);
		expect(emits).toBe(0);
		// Same index object ⇒ no rebuild happened at all (an event for a tool
		// outside the loaded window must cost nothing).
		expect(coordinator.getSnapshot().index).toBe(before.index);
	});

	it("no-ops before any document is loaded", () => {
		const coordinator = new PretextLayoutCoordinator();
		const applied = coordinator.applyLivePatch((messages) => ({
			messages: messages as TreeMessage[],
			changed: true,
		}));
		expect(applied).toBe(false);
		expect(coordinator.getSnapshot().status).toBe("idle");
	});

	it("preserves the viewport by anchoring the rebuild when the patched card resizes", async () => {
		// A tool finishing changes its card's height. The exact list's protected
		// invariant is that a committed row never visually jumps without a user
		// action, so the patch must emit a scroll correction derived from the anchor.
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load(
			"n1",
			buildOptions,
			{ fetchPage: async () => toolPage("running") },
			undefined,
			720,
		);
		const applied = coordinator.applyLivePatch(
			(messages) => ({
				messages: messages.map((msg) =>
					rowWithElements(
						{
							...msg,
						},
						messageBody(msg).map((block) =>
							block.type === "tool_use"
								? { ...block, status: "success", outputJson: "line\nline\nline" }
								: block,
						),
					),
				) as TreeMessage[],
				changed: true,
			}),
			() => ({ scrollTop: 0, pinnedToBottom: true, viewportHeight: 720 }),
		);
		expect(applied).toBe(true);
		const snap = coordinator.getSnapshot();
		// Pinned reader → a bottom-anchored correction keeps the newest content in view.
		expect(snap.scrollTopAnchorKind).toBe("bottom");
		expect(snap.scrollTop).toBeGreaterThanOrEqual(0);
	});

	it("emits no scroll correction when no live view is supplied", async () => {
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load("n1", buildOptions, { fetchPage: async () => toolPage("running") });
		coordinator.applyLivePatch((messages) => ({
			messages: messages.map((msg) => ({ ...msg, contentText: "x" })) as TreeMessage[],
			changed: true,
		}));
		expect(coordinator.getSnapshot().scrollTop).toBeUndefined();
	});
});

/**
 * `scrollTopSmoothFollow` marks the corrections that answer TAIL GROWTH — the
 * shell may glide those to the new bottom (vlist-smooth-follow); every other
 * correction must stay instant (fold/LOD own their transitions, prepend/rebuild/
 * removal are "keep what the reader sees", not "new content arrived").
 */
describe("PretextLayoutCoordinator — scrollTopSmoothFollow stamping", () => {
	const pinnedView = () => ({ scrollTop: 0, pinnedToBottom: true, viewportHeight: 720 });

	it("stamps the streaming-row commit (the primary chase case)", async () => {
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load("n1", buildOptions, { fetchPage: async () => page() });
		const streaming = message(2, "streaming…");
		coordinator.setStreamingMessage(streaming, pinnedView);
		const snap = coordinator.getSnapshot();
		expect(snap.scrollTopAnchorKind).toBe("bottom");
		expect(snap.scrollTopSmoothFollow).toBe(true);
	});

	it("stamps an appended tail message", async () => {
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load("n1", buildOptions, { fetchPage: async () => page() });
		const appended = coordinator.appendMessage(message(2, "three"), pinnedView);
		expect(appended).toBe(true);
		const snap = coordinator.getSnapshot();
		expect(snap.scrollTopAnchorKind).toBe("bottom");
		expect(snap.scrollTopSmoothFollow).toBe(true);
	});

	it("stamps a live patch that resizes a tail card", async () => {
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load("n1", buildOptions, { fetchPage: async () => toolPage("running") });
		coordinator.applyLivePatch(
			(messages) => ({
				messages: messages.map((msg) =>
					rowWithElements(
						{
							...msg,
						},
						messageBody(msg).map((block) =>
							block.type === "tool_use" ? { ...block, status: "success" } : block,
						),
					),
				) as TreeMessage[],
				changed: true,
			}),
			pinnedView,
		);
		const snap = coordinator.getSnapshot();
		expect(snap.scrollTopAnchorKind).toBe("bottom");
		expect(snap.scrollTopSmoothFollow).toBe(true);
	});

	it("never stamps when the captured anchor is not the bottom (unpinned reader)", async () => {
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load("n1", buildOptions, { fetchPage: async () => page() });
		// Reader scrolled up: the correction keeps their place, and there is nothing
		// to glide to — the flag must not leak onto item-kind corrections.
		coordinator.setStreamingMessage(message(2, "streaming…"), () => ({
			scrollTop: 0,
			pinnedToBottom: false,
			viewportHeight: 720,
		}));
		expect(coordinator.getSnapshot().scrollTopSmoothFollow).toBeUndefined();
	});

	it("does not stamp rebuilds (LOD / fold / options)", async () => {
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load("n1", buildOptions, { fetchPage: async () => page() });
		const rebuilt = coordinator.rebuild(
			buildOptions,
			{ kind: "bottom", distanceFromBottom: 0 },
			720,
		);
		expect(rebuilt.scrollTopAnchorKind).toBe("bottom");
		expect(rebuilt.scrollTopSmoothFollow).toBeUndefined();
	});

	it("does not stamp the pinned prepend re-pin (first-screen fill)", async () => {
		const coordinator = new PretextLayoutCoordinator();
		const fetchPage = async (
			_id: string,
			opts: { beforeSeq?: number; limit: number },
		): Promise<PretextDocumentPageResult> =>
			opts.beforeSeq == null
				? {
						messages: [message(2, "three"), message(3, "four")],
						minSeq: 2,
						maxSeq: 3,
						hasNext: false,
						hasPrev: true,
						messageVersion: 3,
					}
				: {
						messages: [message(0, "one"), message(1, "two")],
						minSeq: 0,
						maxSeq: 1,
						hasNext: true,
						hasPrev: false,
						messageVersion: 3,
					};
		await coordinator.load("n1", buildOptions, { fetchPage });
		await coordinator.loadOlder(buildOptions, pinnedView);
		const snap = coordinator.getSnapshot();
		// A prepend re-pin means "keep the tail in view", not "new content arrived":
		// gliding down through the just-loaded history would be wrong.
		expect(snap.scrollTopAnchorKind).toBe("bottom");
		expect(snap.scrollTopSmoothFollow).toBeUndefined();
	});

	it("does not stamp removals and truncations", async () => {
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load("n1", buildOptions, { fetchPage: async () => page() });
		const removed = coordinator.removeMessages(["m-1"], pinnedView);
		expect(removed).toBe(true);
		expect(coordinator.getSnapshot().scrollTopSmoothFollow).toBeUndefined();
	});
});

describe("streaming preparation ownership", () => {
	it("reuses each pane's settled blocks when synthetic row keys collide", async () => {
		const a = new PretextLayoutCoordinator();
		const b = new PretextLayoutCoordinator();
		const emptyPage = async (): Promise<PretextDocumentPageResult> => ({
			messages: [],
			minSeq: -1,
			maxSeq: -1,
			hasNext: false,
			hasPrev: false,
			messageVersion: 0,
		});
		await a.load("stream-pane-a", buildOptions, { fetchPage: emptyPage });
		await b.load("stream-pane-b", buildOptions, { fetchPage: emptyPage });
		const live = (narratorId: string, text: string): TreeMessage => ({
			...message(0, text),
			id: "__streaming__",
			narratorId,
		});
		const firstBlock = (coordinator: PretextLayoutCoordinator) =>
			coordinator.getSnapshot().items?.find((item) => item.spec.kind === "markdown")?.measured
				.blocks[0];
		a.setStreamingMessage(live("stream-pane-a", "A首段\n\n中间段\n\n末段"));
		const initial = firstBlock(a);
		expect(initial).toBeDefined();
		b.setStreamingMessage(live("stream-pane-b", "B首段\n\n不同中间段\n\n不同末段"));
		a.setStreamingMessage(live("stream-pane-a", "A首段\n\n中间段\n\n末段追加"));
		expect(firstBlock(a)).toBe(initial);
		b.reset();
		a.setStreamingMessage(live("stream-pane-a", "A首段\n\n中间段\n\n末段追加继续"));
		expect(firstBlock(a)).toBe(initial);
		a.reset();
	});
});

describe("transient preparation lifecycle", () => {
	function caches(coordinator: PretextLayoutCoordinator) {
		// Inspect the actual owned instances: a separate standalone cache would
		// not prove that the production build/resize/teardown path uses them.
		return {
			streaming: Reflect.get(coordinator, "streamingBlockCache") as StreamingBlockCache,
			segments: Reflect.get(coordinator, "segmentationCache") as MessageSegmentationCache,
		};
	}

	it("keeps resize scoped and retires rows on handoff, release and narrator switch", async () => {
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load("cache-lifecycle", buildOptions, { fetchPage: async () => page() });
		const live = { ...message(2, "settled first\n\nmiddle\n\nlive tail"), id: "__streaming__" };
		coordinator.setStreamingMessage(live);
		const owned = caches(coordinator);
		expect(owned.streaming.size).toBe(1);
		expect(owned.segments.size).toBe(2);
		const first = coordinator
			.getSnapshot()
			.items?.find((item) => item.spec.key.includes("__streaming__"))?.measured.blocks[0];
		expect(first).toBeDefined();
		coordinator.previewWidth(420, () => ({
			scrollTop: 0,
			viewportHeight: 720,
			pinnedToBottom: false,
		}));
		const resized = coordinator
			.getSnapshot()
			.items?.find((item) => item.spec.key.includes("__streaming__"))?.measured.blocks[0];
		expect(resized).toBe(first);
		expect(owned.streaming.size).toBe(1);
		coordinator.setStreamingMessage(null);
		expect(owned.streaming.size).toBe(0);
		coordinator.setStreamingMessage(live);
		coordinator.releaseTransientCaches();
		expect(owned.streaming.size).toBe(0);
		expect(owned.segments.size).toBe(0);
		// Cleanup is idempotent and does not dispose the loaded document.
		coordinator.releaseTransientCaches();
		expect(coordinator.getSnapshot().status).toBe("ready");
		coordinator.setStreamingMessage({ ...live });
		expect(owned.streaming.size).toBe(1);
		coordinator.reset();
		expect(owned.streaming.size).toBe(0);
		expect(owned.segments.size).toBe(0);
	});

	it("reuses historical materials only for stream updates and invalidates for rebuilds", async () => {
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load("segment-lifecycle", buildOptions, { fetchPage: async () => page() });
		const owned = caches(coordinator);
		const historical = coordinator.getSnapshot().input?.messages[0] as unknown as NarratorMsg;
		const initial = owned.segments.getMaterials(historical);
		for (let i = 0; i < 5; i++) {
			coordinator.setStreamingMessage({ ...message(2, `stream ${i}`), id: "__streaming__" });
			expect(owned.segments.getMaterials(historical)).toBe(initial);
		}
		expect(owned.segments.size).toBe(2);
		// An in-place edit keeps the message/array identity; a non-stream rebuild
		// must invalidate rather than trusting reference equality.
		(messageBody(historical) as ReadonlyArray<{ text: string }>)[0].text = "edited historical text";
		coordinator.rebuild(buildOptions);
		expect(owned.segments.getMaterials(historical)).not.toBe(initial);
		coordinator.reset();
	});
});
