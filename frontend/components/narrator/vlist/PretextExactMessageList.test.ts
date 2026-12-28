import { describe, expect, it } from "bun:test";
import { rowWithElements } from "@shared/narrator-blocks/message-blocks";
import { buildPretextLayoutIndex, type PretextLayoutManifest } from "@shared/pretext-layout";
import { NarratorWSManager } from "../../../lib/narrator-ws-manager";
import { resolveOlderHistoryAutoLoadEnabled } from "../history/older-history-auto-load";
import { shellModule, shellSource } from "./guard-source";
import { sliceBracketedRegion } from "./source-slice";
import {
	resolvePretextDocumentView,
	resolveRebuildView,
	shouldForcePretextDocumentLoad,
} from "./usePretextDocument";
import {
	buildExactCatchUpCursor,
	buildExactMessageSnapshot,
	hasRenderableExactLayout,
	isCompactMarkerMessage,
	resolveExactCatchUpRevisionDelta,
	shouldReloadExactDocument,
} from "./vlist-exact-document";
import {
	buildExactListLayout,
	computeToolRunFrames,
	isFramedRunItem,
	resolveRowHitHeight,
} from "./vlist-exact-layout";
import { applyExactScrollCorrection } from "./vlist-exact-scroll";
import type { VListItem } from "./vlist-pipeline";

function makeManifest(): PretextLayoutManifest {
	return {
		layoutRevision: "exact-test",
		documentRevision: 1,
		lod: 5,
		widthBucket: "800",
		metrics: { topPadding: 16, itemGap: 4, bottomPadding: 16 },
		items: [
			{
				itemKey: "m1-bubble",
				firstSeq: 1,
				lastSeq: 1,
				sourceMessageIds: ["m1"],
				kind: "message-bubble",
				height: 40,
			},
			{
				itemKey: "m2-tool",
				firstSeq: 2,
				lastSeq: 3,
				sourceMessageIds: ["m2", "m3"],
				kind: "tool-run",
				height: 80,
			},
		],
	};
}

function shellEffectHarness(marker: string) {
	const source = shellModule("PretextExactMessageList.tsx");
	const markerAt = source.indexOf(marker);
	if (markerAt < 0) throw new Error(`Missing effect marker: ${marker}`);
	const start = source.lastIndexOf("useEffect(", markerAt);
	const effect = sliceBracketedRegion(source.slice(start), "useEffect(");
	if (!effect) throw new Error("Missing shell effect");
	const code = new Bun.Transpiler({ loader: "tsx" }).transformSync(`${effect};`);
	let previous: unknown[] | undefined;
	let cleanup: (() => void) | undefined;
	return (scope: Record<string, unknown>) => {
		new Function("useEffect", ...Object.keys(scope), code)(
			(setup: () => (() => void) | undefined, deps: unknown[]) => {
				if (
					previous &&
					deps.length === previous.length &&
					deps.every((v, i) => Object.is(v, previous?.[i]))
				)
					return;
				cleanup?.();
				previous = deps;
				cleanup = setup();
			},
			...Object.values(scope),
		);
		return cleanup;
	};
}

describe("PretextExactMessageList", () => {
	it("gates first layout, not paging, and reserves the manual header before hasPrev is known", () => {
		const source = shellModule("PretextExactMessageList.tsx");
		const start = source.indexOf("const autoLoadEnabled = resolveOlderHistoryAutoLoadEnabled(");
		const end = source.indexOf("const resolveRecentMessageIds =", start);
		const options = sliceBracketedRegion(source, "usePretextDocument(narratorId, {");
		const layout = options?.match(/layoutReady:\s*([^,]+),/)?.[1];
		const padding = options?.match(/topPadding:\s*([^,]+),/)?.[1];
		const button = source.match(/const showManualOlderLoad = ([^;]+);/)?.[1];
		if (start < 0 || end < start || !layout || !padding || !button)
			throw new Error("Missing layout inputs");
		const evaluate = new Function(
			"resolveOlderHistoryAutoLoadEnabled",
			"userPrefsReady",
			"userPrefs",
			"hasPrev",
			`const viewportNode = {}, layoutGeometryNode = viewportNode, panelVisible = true;
			 const PAGE_PADDING = 16, OLDER_HEADER_HEIGHT = 40;
			 ${source.slice(start, end)}
			 return { ready: ${layout}, top: ${padding}, button: ${button} };`,
		).bind(null, resolveOlderHistoryAutoLoadEnabled);
		const manual = { autoLoadOlderMessages: false };
		expect(evaluate(false, manual, false).ready).toBe(false);
		expect(evaluate(true, manual, false)).toEqual({ ready: true, top: 56, button: false });
		expect(evaluate(true, manual, true)).toEqual({ ready: true, top: 56, button: true });
		expect(evaluate(true, undefined, true)).toEqual({ ready: true, top: 16, button: false });
	});
	it("never reserves an empty footer for automatic paging or puts recovery inside the scrollport", () => {
		const source = shellModule("PretextExactMessageList.tsx");
		const gate = source.match(/const showNewerButton =\s*([^;]+);/)?.[1];
		if (!gate) throw new Error("Missing newer history button gate");
		const show = new Function(
			"hasNext",
			"autoLoadEnabled",
			"exactLayout",
			"viewportHeight",
			`return ${gate};`,
		);
		expect(show(true, true, { totalHeight: 1200 }, 600)).toBe(false);
		expect(show(true, true, { totalHeight: 600 }, 600)).toBe(true);
		expect(show(true, false, { totalHeight: 1200 }, 600)).toBe(true);
		expect(show(false, false, { totalHeight: 500 }, 600)).toBe(false);
		expect(source).toMatch(/\{showNewerButton \? \(\s*<div\s+data-pretext-exact-newer-footer/);
		const viewport = sliceBracketedRegion(source, "const messageViewport = (");
		expect(viewport).toContain("data-pretext-exact-message-list");
		expect(viewport).not.toContain("<HistorySyncNotice");
		expect(source.indexOf("<HistorySyncNotice")).toBeGreaterThan(
			source.indexOf("{messageViewport}"),
		);
	});
	it("a downward gesture at the scroll limit asks for the next page, since no scroll event will", () => {
		const run = shellEffectHarness("const dir = resolveWheelLodStep(event, lodAltGesture);");
		const handlers = new Map<string, (event: unknown) => void>();
		const node = {
			addEventListener: (type: string, handler: (event: unknown) => void) =>
				handlers.set(type, handler),
			removeEventListener() {},
		};
		let distance = 0;
		let requests = 0;
		run({
			viewportRef: { current: node },
			createLodStepThrottle: () => ({ tryStep: () => false }),
			loadedTopNarratorRef: {},
			olderHistoryIntentAtRef: {},
			detachFromBottom() {},
			lodAltGesture: true,
			listenWheelForLodStep: (_node: unknown, onWheel: (event: unknown) => void) => {
				handlers.set("wheel", onWheel);
				return () => {};
			},
			resolveWheelLodStep: () => null,
			getDistanceFromBottom: () => distance,
			BOTTOM_DISTANCE_EPSILON: 1,
			maybeAutoLoadNewer: (_distance: number, scrolledDown: boolean) => {
				if (scrolledDown) requests += 1;
			},
		});
		const touch = (type: string, clientY: number) =>
			handlers.get(type)?.({ touches: [{ clientY }] });
		handlers.get("wheel")?.({ deltaY: -10 });
		touch("touchstart", 100);
		touch("touchmove", 120);
		expect(requests).toBe(0);
		handlers.get("wheel")?.({ deltaY: 10 });
		touch("touchmove", 90);
		expect(requests).toBe(2);
		// Away from the limit the resulting scroll frame decides.
		distance = 40;
		handlers.get("wheel")?.({ deltaY: 10 });
		touch("touchmove", 60);
		expect(requests).toBe(2);
	});
	it("suspension tears down the external subscription and resume installs exactly one owner", () => {
		const run = shellEffectHarness("return externalSubscribeMessages(stableExternalHandlers);");
		let owners = 0;
		let joins = 0;
		const externalSubscribeMessages = () => {
			owners++;
			joins++;
			return () => {
				owners--;
			};
		};
		const scope = { suspended: false, externalSubscribeMessages, stableExternalHandlers: {} };
		run(scope);
		expect({ owners, joins }).toEqual({ owners: 1, joins: 1 });
		run({ ...scope, suspended: true });
		expect({ owners, joins }).toEqual({ owners: 0, joins: 1 });
		run({ ...scope, suspended: true });
		expect(owners).toBe(0);
		const cleanup = run(scope);
		expect({ owners, joins }).toEqual({ owners: 1, joins: 2 });
		cleanup?.();
		expect(owners).toBe(0);
	});

	it("suspension prevents visible/read callbacks and resume republishes the retained visible row", () => {
		const run = shellEffectHarness("const callback = onVisibleMessagesChangeRef.current;");
		const calls: unknown[] = [];
		const scope = {
			suspended: false,
			onVisibleMessagesChangeRef: { current: (value: unknown) => calls.push(value) },
			pretextDocument: { manifest: { items: [{ sourceMessageIds: ["chat-1"], lastSeq: 1 }] } },
			seenWindow: { end: 1 },
		};
		run(scope);
		expect(calls).toEqual([{ id: "chat-1", seq: 1 }]);
		run({ ...scope, suspended: true });
		expect(calls).toHaveLength(1);
		run(scope);
		expect(calls).toEqual([
			{ id: "chat-1", seq: 1 },
			{ id: "chat-1", seq: 1 },
		]);
	});

	it("a retained short canvas cannot fill while suspended, and resumes the normal fill gate", () => {
		const run = shellEffectHarness('if (suspended || pretextDocument.status !== "ready") return;');
		let pages = 0;
		const scope = {
			suspended: true,
			pretextDocument: { status: "ready" },
			hasPrev: true,
			loadingOlder: false,
			pinnedToBottom: true,
			pinnedToBottomRef: { current: true },
			viewportHeight: 720,
			exactLayout: { totalHeight: 40 },
			ITEM_OVERSCAN: 100,
			getLastTrimAt: () => 0,
			trimClockNow: () => 1000,
			TRIM_FILL_COOLDOWN_MS: 500,
			loadOlder: () => {
				pages++;
			},
		};
		run(scope);
		expect(pages).toBe(0);
		run({ ...scope, suspended: false });
		expect(pages).toBe(1);
		run(scope);
		expect(pages).toBe(1);
	});

	it("host mirrors follow canonical patches/trims, not geometry/suspension; denial clears the mirror", () => {
		const run = shellEffectHarness("if (!dataSource?.onWindowChange) return;");
		const mirrors: unknown[] = [];
		const document = {
			messages: [{ id: "chat-1" }, { id: "chat-2" }],
			messageVersion: 0,
			oldestLoadedSeq: 1,
			hasPrev: true,
		};
		const scope = {
			dataSource: { onWindowChange: (window: unknown) => mirrors.push(window) },
			pretextDocument: { document, error: undefined as unknown },
		};
		run(scope);
		run({ ...scope, pretextDocument: { ...scope.pretextDocument } });
		expect(mirrors).toEqual([document]);
		const trimmed = { ...document, messages: document.messages.slice(1), oldestLoadedSeq: 2 };
		run({ ...scope, pretextDocument: { document: trimmed, error: undefined } });
		expect(mirrors).toEqual([document, trimmed]);
		run({ ...scope, pretextDocument: { document: undefined, error: { status: 403 } } });
		expect(mirrors.at(-1)).toEqual({
			messages: [],
			messageVersion: 0,
			oldestLoadedSeq: null,
			hasPrev: false,
		});
	});
	it("registers the actual viewport, follows replacement callbacks and unregisters each target", () => {
		const source = shellModule("PretextExactMessageList.tsx");
		const registration = source.indexOf("return registerIOSScrollToTopTarget(");
		expect(registration).toBeGreaterThan(-1);
		const effectStart = source.lastIndexOf("useLayoutEffect(", registration);
		const effect = sliceBracketedRegion(source.slice(effectStart), "useLayoutEffect(");
		if (!effect) throw new Error("Missing iOS scroll-to-top registration effect");
		const code = new Bun.Transpiler({ loader: "tsx" }).transformSync(`${effect};`);
		const firstNode = { scrollTop: 100 };
		const secondNode = { scrollTop: 100 };
		const viewportRef = { current: firstNode as object | null };
		const scrollTopRef = { current: 100 };
		const targets = new Map<object, () => void>();
		const unprocessedScroll = new Map<object, () => boolean>();
		const calls: string[] = [];
		const register = (node: object, callback: () => void, hasUnprocessedScroll: () => boolean) => {
			targets.set(node, callback);
			unprocessedScroll.set(node, hasUnprocessedScroll);
			return () => {
				targets.delete(node);
				unprocessedScroll.delete(node);
			};
		};
		const install = (node: object | null, callback: () => void) => {
			const lifecycle = { cleanup: undefined as (() => void) | undefined };
			new Function(
				"useLayoutEffect",
				"viewportNode",
				"viewportRef",
				"scrollTopRef",
				"handleIOSScrollToTop",
				"registerIOSScrollToTopTarget",
				code,
			)(
				(setup: () => (() => void) | undefined) => {
					lifecycle.cleanup = setup();
				},
				node,
				viewportRef,
				scrollTopRef,
				callback,
				register,
			);
			return lifecycle.cleanup;
		};
		const firstCleanup = install(firstNode, () => calls.push("first"));
		const firstCallback = targets.get(firstNode);
		firstCallback?.();
		expect(calls).toEqual(["first"]);
		expect(unprocessedScroll.get(firstNode)?.()).toBe(false);
		firstNode.scrollTop = 75;
		expect(unprocessedScroll.get(firstNode)?.()).toBe(true);
		scrollTopRef.current = 75;
		expect(unprocessedScroll.get(firstNode)?.()).toBe(false);
		viewportRef.current = secondNode;
		firstCallback?.();
		expect(calls).toEqual(["first"]);
		firstCleanup?.();
		expect(targets.size).toBe(0);
		const secondCleanup = install(secondNode, () => calls.push("second"));
		targets.get(secondNode)?.();
		expect(calls).toEqual(["first", "second"]);
		viewportRef.current = null;
		secondCleanup?.();
		expect(targets.size).toBe(0);
		install(null, () => calls.push("detached"));
		expect(targets.size).toBe(0);
		expect(effect).toContain("[viewportNode, handleIOSScrollToTop]");
		expect(effect).not.toContain("isActive");
		const action = sliceBracketedRegion(source, "const handleIOSScrollToTop = useCallback(");
		if (!action) throw new Error("Missing iOS scroll-to-top state action");
		expect(action).toContain("scrollExactListToLoadedTop({");
		expect(action).toContain("detachFromBottom,");
		expect(action).toContain("writeScrollTop,");
	});

	it("resolves the current body's canonical owner and slot before a full-text toggle", () => {
		const toggle = sliceBracketedRegion(
			shellModule("PretextExactMessageList.tsx"),
			"onToggleTextExpanded: (bodyKey?: string) => {",
		);
		if (!toggle) throw new Error("missing full-text toggle wiring");
		expect(toggle).toContain("renderItemsRef.current.find");
		expect(toggle).toContain("resolveTextExpansionPreference(item?.spec ?? { key }, bodyKey)");
		expect(toggle).toMatch(
			/isVListTextExpanded\(\s*prev,\s*preference.specKey,\s*preference.bodyKey/,
		);
		expect(toggle).toMatch(
			/setVListTextExpanded\(\s*prev,\s*key,\s*expanded,\s*bodyKey,\s*preference.specKey,\s*preference.bodyKey \?\? null/,
		);
	});

	it("projects the shared prefix index into absolute-position geometry without estimates", () => {
		const index = buildPretextLayoutIndex(makeManifest());
		const layout = buildExactListLayout(index);
		if (!layout) throw new Error("expected exact layout");
		expect(layout.totalHeight).toBe(156);
		expect(layout.items).toEqual([
			{ top: 16, height: 40, bottom: 56 },
			{ top: 60, height: 80, bottom: 140 },
		]);
	});

	it("extends each row's hit box over the gap below it so the canvas has no bare strips", () => {
		// itemGap 4, but item 0 opens a wider SEGMENT_GAP-style boundary (12).
		const manifest: PretextLayoutManifest = {
			...makeManifest(),
			items: [
				{ ...makeManifest().items[0], gapAfter: 12 },
				makeManifest().items[1],
			] as PretextLayoutManifest["items"],
		};
		const layout = buildExactListLayout(buildPretextLayoutIndex(manifest));
		if (!layout) throw new Error("expected exact layout");
		// item 0: top 16 height 40 → next starts at 68 (16+40+12) ⇒ hit 52
		expect(layout.items[1].top).toBe(68);
		expect(resolveRowHitHeight(layout.items, 0, layout.totalHeight)).toBe(52);
		// last item absorbs the trailing bottomPadding: 164 - 68 = 96 (height 80)
		expect(layout.totalHeight).toBe(164);
		expect(resolveRowHitHeight(layout.items, 1, layout.totalHeight)).toBe(96);
	});

	it("uses the base item gap for ordinary boundaries", () => {
		const layout = buildExactListLayout(buildPretextLayoutIndex(makeManifest()));
		if (!layout) throw new Error("expected exact layout");
		// itemGap 4 ⇒ 40 + 4
		expect(resolveRowHitHeight(layout.items, 0, layout.totalHeight)).toBe(44);
	});

	it("never shrinks a row below its own height (zero gap, bad index, missing data)", () => {
		const items = [
			{ top: 16, height: 40, bottom: 56 },
			// gapAfter 0 (consecutive frameless in-run cards): hit == own height
			{ top: 56, height: 30, bottom: 86 },
		];
		expect(resolveRowHitHeight(items, 0, 102)).toBe(40);
		expect(resolveRowHitHeight(items, 1, 102)).toBe(46);
		// A totalHeight behind the row (inconsistent input) must not produce a
		// negative / shrunken box.
		expect(resolveRowHitHeight(items, 1, 10)).toBe(30);
		expect(resolveRowHitHeight(items, 1, Number.NaN)).toBe(30);
		// Out of range → 0 (nothing to render).
		expect(resolveRowHitHeight(items, 9, 102)).toBe(0);
		expect(resolveRowHitHeight([], 0, 0)).toBe(0);
	});

	it("adds footer height only to bottom-anchor corrections", () => {
		expect(applyExactScrollCorrection(120, "item", 64)).toBe(120);
		expect(applyExactScrollCorrection(120, "bottom", 64)).toBe(184);
	});

	it("reloads for a newer revision only once an index exists and the reader is at the bottom", () => {
		// Pinned to the bottom: a newer persisted revision rebuilds immediately.
		expect(shouldReloadExactDocument(4, 3, true, true)).toBe(true);
		// Same revision: nothing to apply regardless of scroll position.
		expect(shouldReloadExactDocument(3, 3, true, true)).toBe(false);
		// No index yet: the initial load path owns this, not the reload gate.
		expect(shouldReloadExactDocument(4, 3, false, true)).toBe(false);
		// Scrolled up (reading history): defer the structural reload so the reader
		// is not snapped back to the tail; it fires when they return to the bottom.
		expect(shouldReloadExactDocument(4, 3, true, false)).toBe(false);
	});

	it("counts a multi-message catch-up once so the next structural event reloads", () => {
		let messageRevision = 10;
		let appliedRevision = 10;
		const catchUpDelta = resolveExactCatchUpRevisionDelta({
			initialSync: false,
			topLevelCount: 2,
			appliedCount: 2,
			orphanChildrenCount: 0,
			subagentActivitiesCount: 0,
		});

		expect(catchUpDelta).toEqual({ messageRevisionDelta: 1, appliedRevisionDelta: 1 });
		messageRevision += catchUpDelta.messageRevisionDelta;
		appliedRevision += catchUpDelta.appliedRevisionDelta;
		expect(shouldReloadExactDocument(messageRevision, appliedRevision, true, true)).toBe(false);

		// The following structural event gets its own revision and must not be mistaken
		// for an already-applied catch-up message.
		messageRevision += 1;
		expect(shouldReloadExactDocument(messageRevision, appliedRevision, true, true)).toBe(true);
	});

	it("never marks a partially applied or orphaned catch-up as synced, even on initial subscribe", () => {
		for (const initialSync of [true, false]) {
			for (const [topLevelCount, appliedCount, orphanChildrenCount] of [
				[2, 1, 0],
				[2, 0, 0],
				[1, 1, 1],
				[0, 0, 1],
			]) {
				const delta = resolveExactCatchUpRevisionDelta({
					initialSync,
					topLevelCount,
					appliedCount,
					orphanChildrenCount,
					subagentActivitiesCount: 0,
				});
				expect(delta).toEqual({ messageRevisionDelta: 1, appliedRevisionDelta: 0 });
				expect(
					shouldReloadExactDocument(
						delta.messageRevisionDelta,
						delta.appliedRevisionDelta,
						true,
						false,
					),
				).toBe(false);
				expect(
					shouldReloadExactDocument(
						delta.messageRevisionDelta,
						delta.appliedRevisionDelta,
						true,
						true,
					),
				).toBe(true);
			}
		}
	});

	it("forces a fresh document load once per explicit reload token", () => {
		expect(shouldForcePretextDocumentLoad(1, 0)).toBe(true);
		expect(shouldForcePretextDocumentLoad(1, 1)).toBe(false);
		expect(shouldForcePretextDocumentLoad(2, 1)).toBe(true);
	});

	it("recognizes compact / segment_compact markers for the in-place insert path", () => {
		// These markers get the in-place treatment (append at the tail, insert
		// mid-window, live-patch on the status flip) instead of the deferred reload.
		expect(
			isCompactMarkerMessage(
				rowWithElements({}, [{ type: "compact", status: "compacting" }]) as never,
			),
		).toBe(true);
		expect(
			isCompactMarkerMessage(
				rowWithElements({}, [{ type: "segment_compact", status: "compacted" }]) as never,
			),
		).toBe(true);
		// Ordinary messages and the OTHER structural inserts must not take that path.
		expect(isCompactMarkerMessage(rowWithElements({}, [{ type: "text" }]) as never)).toBe(false);
		expect(isCompactMarkerMessage(rowWithElements({}, [{ type: "ask_in_passing" }]) as never)).toBe(
			false,
		);
		expect(
			isCompactMarkerMessage(rowWithElements({}, [{ type: "context_cleared" }]) as never),
		).toBe(false);
		expect(isCompactMarkerMessage(undefined)).toBe(false);
		expect(isCompactMarkerMessage({ blocks: null } as never)).toBe(false);
	});

	it("keeps a subagent's dual-broadcast row out of this document's revision count", () => {
		// The parent page receives a subagent row tagged with `parentToolUseId`
		// (`isForeignSubagentRow`), and it is not a row of THIS document. Counting it as a
		// structural change left the applied revision behind with nothing to apply — and
		// that gap is exactly the unread count the scroll-to-bottom badge renders, so a
		// subagent running beside the parent inflated a badge scrolling could never clear.
		// Both realtime entry points must decline it, or one path silently keeps counting.
		const source = shellModule("PretextExactMessageList.tsx");
		expect(source.match(/isForeignSubagentRow\(message\)/g)?.length).toBe(2);
	});

	it("prefers the synchronous live scroll view when capturing a rebuild anchor", () => {
		const fallback = { scrollTop: 120, viewportHeight: 600, pinnedToBottom: false };
		const live = { scrollTop: 480, viewportHeight: 640, pinnedToBottom: true };
		expect(resolvePretextDocumentView(fallback, () => live)).toBe(live);
		expect(resolvePretextDocumentView(fallback)).toBe(fallback);
	});

	it("honors the gesture focus point only for an LOD switch", () => {
		const view = { scrollTop: 480, viewportHeight: 640, pinnedToBottom: false, focusOffset: 720 };
		// An LOD switch is the gesture: keep the point the user is pointing at.
		expect(resolveRebuildView(view, true)).toBe(view);
		// Any other rebuild (width change, live patch, older page) fires without the
		// user pointing at anything — a stale pointer must not shift the document.
		expect(resolveRebuildView(view, false).focusOffset).toBeUndefined();
		// No focus in play → the same object, so the identity-sensitive callers below
		// see no spurious change.
		const plain = { scrollTop: 480, viewportHeight: 640, pinnedToBottom: false };
		expect(resolveRebuildView(plain, false)).toBe(plain);
	});

	it("keeps the previous complete layout renderable while replacement input is loading", () => {
		const index = buildPretextLayoutIndex(makeManifest());
		expect(hasRenderableExactLayout(index, 2, 2)).toBe(true);
		expect(hasRenderableExactLayout(index, 1, 2)).toBe(false);
		expect(hasRenderableExactLayout(undefined, 0, 0)).toBe(false);
	});

	it("seeds reconnect catch-up from the last loaded top-level message", () => {
		expect(buildExactCatchUpCursor([{ id: "m1" }, { id: "m2" }])).toEqual({
			parentLastMessageId: "m2",
		});
		expect(buildExactCatchUpCursor([{ id: "m1" }, {}, { id: null }])).toEqual({
			parentLastMessageId: "m1",
		});
		expect(buildExactCatchUpCursor([])).toBeUndefined();
	});

	it("pairs exact document cursor and version, including empty snapshots", () => {
		expect(buildExactMessageSnapshot([{ id: "m1" }, { id: "m2" }], 5)).toEqual({
			cursor: { parentLastMessageId: "m2" },
			messageVersion: 5,
		});
		expect(buildExactMessageSnapshot([], 0)).toEqual({
			cursor: undefined,
			messageVersion: 0,
		});
		expect(buildExactMessageSnapshot([{ id: "m1" }], undefined)).toBeUndefined();
	});

	it("sends the exact REST coordinate even after a shared panel subscription advances", () => {
		const manager = new NarratorWSManager();
		manager.subscribe(["n1"], { kind: "panel" });
		manager.updateCatchUpCursor("n1", { parentLastMessageId: "panel-new" });
		manager.updateMessageVersion("n1", 6);
		const handle = manager.subscribe(["n1"], {
			kind: "messages",
			initialMessageSnapshot: buildExactMessageSnapshot([{ id: "exact-old" }], 5),
		});
		const sent: Array<Record<string, unknown>> = [];
		const internals = manager as unknown as {
			ws: { readyState: number; send: (payload: string) => void };
			_sendSubscribe: (subscription: typeof handle, narratorIds: string[]) => void;
		};
		internals.ws = {
			readyState: WebSocket.OPEN,
			send: (payload) => sent.push(JSON.parse(payload) as Record<string, unknown>),
		};

		internals._sendSubscribe(handle, ["n1"]);

		expect(sent[0]).toMatchObject({
			catchUpCursor: { parentLastMessageId: "exact-old" },
			version: 5,
		});
	});

	it("keeps the experimental shell independent from band geometry", () => {
		const source = shellSource();
		expect(source).toContain("pretextDocument.index");
		expect(source).toContain('position: "absolute"');
		expect(source).toContain('overflow: "hidden"');
		expect(source).toContain("exactLayout.totalHeight");
		// Rows tile the canvas via an outer hit box and center their own column, so
		// a drag-selection never crosses a caret-less strip (gaps / side margins).
		const rowProps = sliceBracketedRegion(source, "const rowProps: ExactRowProps = {");
		expect(rowProps).toMatch(
			/hitHeight:\s*resolveRowHitHeight\(\s*exactLayout\.items,\s*itemIndex,\s*exactLayout\.totalHeight,?\s*\)/,
		);
		expect(rowProps).toMatch(/contentWidth:\s*item\.contentWidth\s*\?\?\s*contentWidth/);
		// The projected geometry must reach ExactRow unchanged through the element factory.
		expect(source).toMatch(/windowRowProjections\.push\(\{\s*props: rowProps,/);
		expect(source).toContain("useVListWindowRows(narratorId, windowRowProjections)");
		expect(shellModule("useVListWindowRows.tsx")).toContain("<ExactRow key={key} {...props} />");
		expect(source).toContain("{ minHeight: hitHeight } : { height: hitHeight }");
		expect(source).toContain('style={{ position: "relative", width: "100%" }}');
		expect(source).toContain("const resolveExactToolColor = useCallback");
		expect(source).toContain("resolveToolColor: resolveExactToolColor");
		expect(source).toContain("getCurrentView: readCurrentView");
		const liveView = sliceBracketedRegion(source, "const readCurrentView = useCallback(");
		expect(liveView).toContain("const view = readViewportView();");
		const visibleView = sliceBracketedRegion(source, "const readViewportView = useCallback(");
		expect(visibleView).toContain("visibleViewportRef.current.read(");
		expect(visibleView).toContain("viewportRef.current");
		expect(visibleView).toContain("scrollTop: scrollTopRef.current");
		expect(visibleView).toContain("viewportHeight: viewportHeightRef.current");
		// An LOD gesture must report the point it is centered on, so the rebuild
		// re-anchors THAT content instead of yanking the viewport top into place.
		expect(source).toContain("focusOffset: resolveLodFocusOffset(");
		expect(source).toContain("createLodFocusPoint(clientY, node.getBoundingClientRect().top, now)");
		expect(source).toContain("emit(dir, event.clientY)");
		expect(source).toContain("emit(dir, pinchCenterY(Array.from(event.touches)))");
		// The alt-gesture preference is threaded through so the wheel handler can
		// fall through to normal scrolling when the gesture is turned off.
		expect(source).toContain("resolveWheelLodStep(event, lodAltGesture)");
		expect(source).toContain("resolvePinchLodStep(distance / pinchBaseline)");
		expect(source).not.toContain("computeSparseBandSpacers");
		expect(source).not.toContain("bandHeights");
	});
});

/** Minimal structural VListItem stub for the frame-grouping helpers. */
function stubItem(
	kind: string,
	key: string,
	measured: { inRun?: boolean; borderHeight?: number },
): VListItem {
	return {
		spec: { kind, key, data: {} },
		measured: { height: 40, blocks: [], frame: {}, ...measured },
	} as unknown as VListItem;
}

const toolCallInRun = (key: string) => stubItem("tool-call", key, { inRun: true });
const toolCallStandalone = (key: string) => stubItem("tool-call", key, { inRun: false });
const subagentInRun = (key: string) => stubItem("subagent-card", key, { borderHeight: 0 });
const subagentStandalone = (key: string) => stubItem("subagent-card", key, { borderHeight: 2 });

describe("isFramedRunItem", () => {
	it("flags only frameless in-run tool/subagent cards", () => {
		expect(isFramedRunItem(undefined)).toBe(false);
		expect(isFramedRunItem(toolCallInRun("a"))).toBe(true);
		expect(isFramedRunItem(toolCallStandalone("a"))).toBe(false);
		expect(isFramedRunItem(subagentInRun("a"))).toBe(true);
		expect(isFramedRunItem(subagentStandalone("a"))).toBe(false);
		expect(isFramedRunItem(stubItem("markdown", "m", {}))).toBe(false);
	});
});

describe("computeToolRunFrames", () => {
	it("returns no frames for an empty list", () => {
		expect(computeToolRunFrames([])).toEqual([]);
	});

	it("groups a run of 3 consecutive in-run tool cards into one frame", () => {
		const items = [toolCallInRun("t1"), toolCallInRun("t2"), toolCallInRun("t3")];
		expect(computeToolRunFrames(items)).toEqual([{ key: "run:t1", start: 0, end: 2 }]);
	});

	it("produces separate frames for two runs split by a message bubble", () => {
		const items = [
			toolCallInRun("t1"),
			toolCallInRun("t2"),
			stubItem("message-bubble", "m", {}),
			toolCallInRun("t3"),
			toolCallInRun("t4"),
		];
		expect(computeToolRunFrames(items)).toEqual([
			{ key: "run:t1", start: 0, end: 1 },
			{ key: "run:t3", start: 3, end: 4 },
		]);
	});

	it("keys each frame by its first member, not by its index", () => {
		// The fold transition pairs a frame's before/after geometry by this key. An
		// index-keyed frame would be paired with a DIFFERENT run's box whenever a fold
		// earlier in the document renumbered the items, which is precisely the rebuild
		// the transition has to diff across.
		const before = [stubItem("markdown", "m", {}), toolCallInRun("t1"), toolCallInRun("t2")];
		// Same run, one extra element inserted above it: every index shifted by one.
		const after = [
			stubItem("markdown", "m", {}),
			stubItem("markdown", "n", {}),
			toolCallInRun("t1"),
			toolCallInRun("t2"),
		];
		const [beforeFrame] = computeToolRunFrames(before);
		const [afterFrame] = computeToolRunFrames(after);
		expect(beforeFrame?.start).not.toBe(afterFrame?.start);
		expect(beforeFrame?.key).toBe(afterFrame?.key);
	});

	it("never frames a lone in-run item (≥2 guard)", () => {
		const items = [
			stubItem("markdown", "m", {}),
			toolCallInRun("t1"),
			stubItem("markdown", "n", {}),
		];
		expect(computeToolRunFrames(items)).toEqual([]);
	});

	it("ignores standalone (bordered) cards", () => {
		const items = [toolCallStandalone("t1"), toolCallStandalone("t2")];
		expect(computeToolRunFrames(items)).toEqual([]);
	});

	it("merges a mixed tool-call + subagent-card run into one frame", () => {
		const items = [toolCallInRun("t1"), subagentInRun("s1"), toolCallInRun("t2")];
		expect(computeToolRunFrames(items)).toEqual([{ key: "run:t1", start: 0, end: 2 }]);
	});

	it("does not extend a run through a standalone subagent card", () => {
		const items = [toolCallInRun("t1"), subagentStandalone("s1"), toolCallInRun("t2")];
		expect(computeToolRunFrames(items)).toEqual([]);
	});
});
