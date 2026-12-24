import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import type { TreeMessage } from "@frontend/lib/api/types";
import { rowWithElements } from "@shared/narrator-blocks/message-blocks";
import { parseHTML } from "linkedom";
import { act, useCallback, useMemo, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AsyncQuestionSlot, PermissionCallbacks } from "../narrator-panel-types";
import { shellModule } from "./guard-source";
import { measureToolCall, type ToolCallData } from "./measure/measure-tool-call";
import { installCanvasStub } from "./measure/test-canvas-stub";
import {
	type PretextLayoutBuildOptions,
	PretextLayoutCoordinator,
	type PretextLayoutCoordinatorSnapshot,
} from "./pretext-layout-coordinator";
import { resolveRenderExtra } from "./render-registry";
import { sliceBracketedRegion } from "./source-slice";
import type { VListRenderLabels } from "./useVListLabels";
import { useVListTraceBindings } from "./useVListTraceBindings";
import type { VListViewTarget } from "./vlist-content-view-target";
import { computeToolRunFrames } from "./vlist-exact-layout";
import {
	ownerRequestKey,
	resolveItemViewTargets,
	resolveTraceRowViewTargets,
} from "./vlist-exact-row-state";
import { retainKeysInPlace } from "./vlist-head-trim";
import { pruneHeightOverrides } from "./vlist-height-overrides";
import { createVListInteractionState, isFullPayloadRequestedRow } from "./vlist-interaction-state";
import { useOutlineAskSlots } from "./vlist-outline-ask-bridge";
import {
	type ConfirmedQuestion,
	usePermissionSlots,
	useTracePermissionSlots,
} from "./vlist-permission-bridge";
import type { VListItem } from "./vlist-pipeline";
import { resolveSpecTaskLiveGate } from "./vlist-spec-task-live";
import { hostsUnpredictableBlock } from "./vlist-unpredictable-blocks";

const source = shellModule("PretextExactMessageList.tsx");

/** Execute the production declarations, including their actual hook dependencies. */
function declaration(name: string, call: string): string {
	const start = source.indexOf(`const ${name} = ${call}`);
	if (start < 0) throw new Error(`Missing metadata declaration: ${name}`);
	const end = source.indexOf("(", start);
	const anchor = source.slice(start, end + 1);
	const result = sliceBracketedRegion(source, anchor);
	if (!result) throw new Error(`Unterminated metadata declaration: ${name}`);
	return `${result};`;
}

const geometryStart = source.indexOf("const renderItems = pretextDocument.items;");
const geometryEnd = source.indexOf("const renderItemsRef = useRef(renderItems);", geometryStart);
if (geometryStart < 0 || geometryEnd < geometryStart) throw new Error("Missing metadata facades");

let metadataRuns = 0;
const runtime = {
	useCallback,
	useMemo: (build: () => unknown, deps: readonly unknown[]) =>
		useMemo(
			() => {
				metadataRuns++;
				return build();
			},
			// Execute the production memo's own dependencies, not a test substitute.
			deps,
		),
	usePermissionSlots,
	useOutlineAskSlots,
	useTracePermissionSlots,
	useVListTraceBindings,
	computeToolRunFrames,
	resolveSpecTaskLiveGate,
	hostsUnpredictableBlock,
	pruneHeightOverrides,
	resolveItemViewTargets,
	resolveTraceRowViewTargets,
	resolveRenderExtra,
	resolveToolDetailStatus: () => ({ loading: false }),
	isFullPayloadRequestedRow,
	ownerRequestKey,
};

interface MetadataInput {
	pretextDocument: PretextLayoutCoordinatorSnapshot;
	contentWidth: number;
	rowWidthsRef: { current: Pick<ReadonlyMap<string, number>, "get"> };
	measuredByKeyRef: { current: Pick<ReadonlyMap<string, VListItem["measured"]>, "get"> };
	heightOverrideWidthsRef: { current: Map<string, number> };
	heightOverrides: ReadonlyMap<string, number>;
	editingRow: { key: string } | null;
	openTarget: VListViewTarget | null;
	renderLabels: VListRenderLabels;
	/** The mounted rows, and the questions the production hook answered for them. */
	visible: { start: number; end: number };
	asyncQuestions: ReadonlyMap<string, AsyncQuestionSlot>;
	questionFailures: ReadonlyMap<string, () => void>;
	questionReceipts: ReadonlyMap<string, ConfirmedQuestion>;
	questionsEnabled: boolean;
	permCb: PermissionCallbacks | undefined;
}
interface MetadataResult {
	semanticItems: readonly VListItem[];
	slotHosts: readonly VListItem[];
	semanticManifestItems: NonNullable<PretextLayoutCoordinatorSnapshot["manifest"]>["items"];
	permissionSlotByKey: ReturnType<typeof usePermissionSlots>;
	outlineAskSlotByKey: ReturnType<typeof useOutlineAskSlots>;
	tracePermissionSlotsByKey: ReturnType<typeof useTracePermissionSlots>;
	traceBindingsByKey: ReturnType<typeof useVListTraceBindings>;
	dynamicRowKeys: ReadonlySet<string>;
	effectiveHeightOverrides: ReadonlyMap<string, number>;
	toolRunFrames: ReturnType<typeof computeToolRunFrames>;
	specTaskLiveGate: ReturnType<typeof resolveSpecTaskLiveGate>;
	sourceIdsByKey: ReadonlyMap<string, readonly string[]>;
	openTargetState: { target?: VListViewTarget; loading: boolean };
}

const metadataCode = `
	const { ${Object.keys(runtime).join(", ")} } = runtime;
	return function metadata(input, stable) {
		const { pretextDocument, contentWidth, rowWidthsRef, measuredByKeyRef,
			heightOverrideWidthsRef, heightOverrides, editingRow, openTarget, renderLabels,
			visible, asyncQuestions, questionFailures, questionReceipts, questionsEnabled, permCb } = input;
		const { narratorId, rowToolMetaIndex, reflectionIndex,
			activeInteraction, tailMeta, selectionIndex, rowHandlers } = stable;
		const isActive = false;
		const enableOutlineAsk = true;
		const dataSource = undefined;
		${source.slice(geometryStart, geometryEnd)}
		${declaration("outlineAskSlotByKey", "useOutlineAskSlots")}
		${declaration("receiptKey", "useCallback")}
		${declaration("confirmedQuestion", "useCallback")}
		${declaration("slotHosts", "useMemo")}
		${declaration("permissionSlotByKey", "usePermissionSlots")}
		${declaration("tracePermissionSlotsByKey", "useTracePermissionSlots")}
		${declaration("dynamicRowKeys", "useMemo")}
		${declaration("effectiveHeightOverrides", "useMemo")}
		${declaration("toolRunFrames", "useMemo")}
		${declaration("specTaskLiveGate", "useMemo")}
		${declaration("sourceIdsByKey", "useMemo")}
		${declaration("traceBindingsByKey", "useVListTraceBindings")}
		${declaration("openTargetState", "useMemo")}
		return { semanticItems, semanticManifestItems, slotHosts, permissionSlotByKey, outlineAskSlotByKey,
			tracePermissionSlotsByKey, dynamicRowKeys, effectiveHeightOverrides,
			toolRunFrames, specTaskLiveGate, sourceIdsByKey, traceBindingsByKey, openTargetState };
	};
`;
const transpiler = new Bun.Transpiler({ loader: "tsx" });
const executeMetadata = new Function("runtime", transpiler.transformSync(metadataCode))(
	runtime,
) as (input: MetadataInput, stable: ReturnType<typeof stableInputs>) => MetadataResult;

const labels = {
	reasoning: { reasoning: "Reasoning", thinking: "Thinking" },
	toolCall: { sections: {} },
	subagent: { prompt: "Prompt" },
} as VListRenderLabels;
function stableInputs() {
	return {
		narratorId: "metadata-resize",
		rowToolMetaIndex: new Map(),
		reflectionIndex: new Map(),
		activeInteraction: createVListInteractionState(5),
		tailMeta: {},
		selectionIndex: null,
		rowHandlers: undefined,
	};
}

let disposeCanvas: () => void;
let root: Root | undefined;
let host: HTMLDivElement;
let result: MetadataResult;
let rowWidths: MetadataInput["rowWidthsRef"]["current"];
let measured: MetadataInput["measuredByKeyRef"]["current"];
const widthStamps = { current: new Map<string, number>() };
const emptyOverrides = new Map<string, number>();
const mountedWindow = { start: 0, end: 10 };
const noQuestions: MetadataInput["asyncQuestions"] = new Map();
const noFailures: MetadataInput["questionFailures"] = new Map();
const noReceipts: MetadataInput["questionReceipts"] = new Map();

beforeAll(() => {
	disposeCanvas = installCanvasStub();
	const { window } = parseHTML("<!doctype html><html><body></body></html>");
	Object.assign(globalThis, {
		window,
		document: window.document,
		navigator: window.navigator,
		HTMLElement: window.HTMLElement,
		IS_REACT_ACT_ENVIRONMENT: true,
	});
});
afterAll(() => disposeCanvas());
afterEach(() => {
	act(() => root?.unmount());
	root = undefined;
	host?.remove();
	metadataRuns = 0;
	widthStamps.current.clear();
});

function Harness(props: Pick<MetadataInput, "pretextDocument"> & Partial<MetadataInput>) {
	const stable = useRef(stableInputs()).current;
	const rowWidthsRef = useRef<MetadataInput["rowWidthsRef"]["current"]>(new Map());
	const measuredByKeyRef = useRef<MetadataInput["measuredByKeyRef"]["current"]>(new Map());
	result = executeMetadata(
		{
			contentWidth: 860,
			rowWidthsRef,
			measuredByKeyRef,
			heightOverrideWidthsRef: widthStamps,
			heightOverrides: emptyOverrides,
			editingRow: null,
			openTarget: null,
			renderLabels: labels,
			visible: mountedWindow,
			asyncQuestions: noQuestions,
			questionFailures: noFailures,
			questionReceipts: noReceipts,
			questionsEnabled: true,
			permCb: undefined,
			...props,
		},
		stable,
	);
	rowWidths = rowWidthsRef.current;
	measured = measuredByKeyRef.current;
	return null;
}
function render(
	snapshot: PretextLayoutCoordinatorSnapshot,
	extra: Partial<MetadataInput> = {},
): MetadataResult {
	if (!root) {
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
	}
	act(() => root?.render(<Harness pretextDocument={snapshot} {...extra} />));
	return result;
}

const build: PretextLayoutBuildOptions = {
	lod: 5,
	widthBucket: "860",
	contentWidth: 860,
	viewportHeight: 260,
	topPadding: 16,
	bottomPadding: 24,
	gap: 4,
};
const view = () => ({ scrollTop: 0, viewportHeight: 260, pinnedToBottom: false });
let fixtureId = 0;
async function fixture() {
	const narratorId = `metadata-fixture-${++fixtureId}`;
	const messages: TreeMessage[] = Array.from({ length: 120 }, (_, seq) =>
		rowWithElements(
			{
				id: `${narratorId}-m${seq}`,
				narratorId,
				parentToolUseId: null,
				role: "assistant",
				contentText: null,
				toolCalls: [],
				createdAt: "2026-08-01T00:00:00.000Z",
				seq,
			},
			[{ type: "text", text: `Paragraph ${seq}. ${"Wrapping content. ".repeat(20)}` }],
		),
	);
	const coordinator = new PretextLayoutCoordinator();
	await coordinator.load(narratorId, build, {
		fetchPage: async (_id, options) => {
			const eligible = messages.filter((message) =>
				options.beforeSeq == null ? true : (message.seq ?? 0) < options.beforeSeq,
			);
			const page = eligible.slice(-options.limit);
			return {
				messages: page,
				messageVersion: 1,
				minSeq: page[0]?.seq ?? null,
				maxSeq: page.at(-1)?.seq ?? null,
				hasPrev: (page[0]?.seq ?? 0) > 0,
				hasNext: false,
			};
		},
	});
	while (coordinator.getSnapshot().hasPrev) await coordinator.loadOlder(build, view);
	expect(coordinator.getSnapshot().items).toHaveLength(120);
	return { coordinator, messages };
}

function complete(coordinator: PretextLayoutCoordinator) {
	const snapshot = coordinator.getSnapshot();
	if (!snapshot.items || !snapshot.index || !snapshot.semanticItems || !snapshot.semanticManifest)
		throw new Error("Expected a full semantic document");
	return { ...snapshot, items: snapshot.items, index: snapshot.index };
}

describe("width previews retain production semantic metadata", () => {
	it("keeps baseline refs and real hook maps stable without re-running metadata memos", async () => {
		const { coordinator } = await fixture();
		const baseline = complete(coordinator);
		const initial = render(baseline);
		const runs = metadataRuns;
		for (const [frame, width] of [420, 480, 520, 420].entries()) {
			coordinator.previewWidth(width, view);
			const snapshot = complete(coordinator);
			expect(snapshot.items).not.toBe(baseline.items);
			expect(snapshot.manifest).not.toBe(baseline.manifest);
			expect(snapshot.semanticItems).toBe(baseline.items);
			expect(snapshot.semanticManifest).toBe(baseline.manifest);
			const current = render(snapshot);
			// Width validation still runs, but scans only the empty override map.
			expect(metadataRuns).toBe(runs + frame + 1);
			for (const name of [
				"slotHosts",
				"permissionSlotByKey",
				"outlineAskSlotByKey",
				"tracePermissionSlotsByKey",
				"traceBindingsByKey",
				"dynamicRowKeys",
				"toolRunFrames",
				"specTaskLiveGate",
				"sourceIdsByKey",
				"openTargetState",
			] as const) {
				expect(current[name]).toBe(initial[name]);
			}
		}
	});

	it("queries current preview widths/measurements in O(1), not the semantic baseline", async () => {
		const { coordinator } = await fixture();
		const baseline = complete(coordinator);
		const firstKey = baseline.items[0]?.spec.key;
		const lastKey = baseline.items.at(-1)?.spec.key;
		if (!firstKey || !lastKey) throw new Error("Expected fixture rows");
		coordinator.previewWidth(420, view);
		const snapshot = complete(coordinator);
		let reads = 0;
		const items = new Proxy(snapshot.items, {
			get(target, key, receiver) {
				if (key === "map" || key === Symbol.iterator) throw new Error("Full geometry scan");
				if (typeof key === "string" && /^\d+$/.test(key)) reads++;
				return Reflect.get(target, key, receiver);
			},
		});
		render({ ...snapshot, items });
		expect(reads).toBe(0);
		expect(rowWidths.get(firstKey)).toBe(420);
		expect(rowWidths.get(lastKey)).toBe(860);
		expect(measured.get(firstKey)).toBe(snapshot.items[0]?.measured);
		expect(measured.get(firstKey)).not.toBe(baseline.items[0]?.measured);
		expect(measured.get(lastKey)).toBe(baseline.items.at(-1)?.measured);
		expect(rowWidths.get("missing")).toBeUndefined();
		expect(measured.get("missing")).toBeUndefined();
		expect(reads).toBe(5);
	});

	it("hosts a mounted question from the semantic window, unchanged by width previews", async () => {
		const { coordinator } = await fixture();
		const baseline = complete(coordinator);
		const data: ToolCallData = {
			toolName: "AskUserQuestion",
			toolUseId: "ask-use",
			summary: "Path?",
			status: "success",
			category: "ask",
		};
		const key = "tool-ask-use";
		const askAt = (width: number) =>
			({
				spec: {
					kind: "tool-call",
					key,
					data: { ...data, toolDetailRef: { toolCallId: "ledger" } },
				},
				measured: measureToolCall(data, width, 5, { preferOpen: true, isRecent: false }),
				contentWidth: width,
			}) as unknown as VListItem;
		const withAsk = (items: readonly VListItem[], width: number) =>
			items.map((item, index) => (index === 3 ? askAt(width) : item));
		const semantic = withAsk(baseline.items, 860);
		const asyncQuestions = new Map<string, AsyncQuestionSlot>([
			[
				"ledger",
				{
					question: {
						id: "question",
						narratorId: "metadata-resize",
						toolCallId: "ledger",
						toolUseId: "ask-use",
						status: "open",
						questions: [{ id: "path", header: "Path?", options: [{ header: "A" }] }],
						origin: "agent_async",
						answerMessageId: null,
						decidedBy: null,
						decidedAt: null,
						createdAt: "2026-08-01T00:00:00.000Z",
					},
				},
			],
		]);
		const initial = render(
			{ ...baseline, items: semantic, semanticItems: semantic },
			{ asyncQuestions },
		);
		// Only the mounted window is searched, and its rows are the committed ones.
		expect(initial.slotHosts).toHaveLength(10);
		for (const [index, item] of initial.slotHosts.entries()) expect(item).toBe(semantic[index]);
		expect([...initial.permissionSlotByKey.keys()]).toEqual([key]);

		coordinator.previewWidth(420, view);
		const snapshot = complete(coordinator);
		const preview = { ...snapshot, items: withAsk(snapshot.items, 420), semanticItems: semantic };
		expect(preview.items[0]).not.toBe(semantic[0]);
		const resized = render(preview, { asyncQuestions });
		// A preview frame must not rebuild (and so remount) the reader's open form.
		expect(resized.slotHosts).toBe(initial.slotHosts);
		expect(resized.permissionSlotByKey).toBe(initial.permissionSlotByKey);

		// A confirmed receipt still owns the visible row with no live summary. Its
		// callback and slot must survive a width preview, but not a disabled surface.
		const receipt: ConfirmedQuestion = {
			narratorId: "metadata-resize",
			id: "question",
			toolCallId: "ledger",
			status: "answered",
		};
		const questionReceipts = new Map([
			[JSON.stringify([receipt.narratorId, receipt.toolCallId]), receipt],
		]);
		const settled = render(
			{ ...baseline, items: semantic, semanticItems: semantic },
			{ questionReceipts },
		);
		expect(settled.slotHosts).toHaveLength(10);
		expect([...settled.permissionSlotByKey.keys()]).toEqual([key]);
		const settledPreview = render(preview, { questionReceipts });
		expect(settledPreview.slotHosts).toBe(settled.slotHosts);
		expect(settledPreview.permissionSlotByKey).toBe(settled.permissionSlotByKey);
		expect(
			render(preview, { questionReceipts, questionsEnabled: false }).permissionSlotByKey.size,
		).toBe(0);
		// Scrolled out of the window there is no form left to own.
		const away = render(preview, { asyncQuestions, visible: { start: 10, end: 20 } });
		expect(away.slotHosts.map((item) => item.spec.key)).toEqual(
			semantic.slice(10, 20).map((item) => item.spec.key),
		);
		expect(away.permissionSlotByKey.size).toBe(0);

		// A blocking request may be anywhere in the loaded history: the whole document again.
		const permCb = {
			pendingPermissions: [
				{ id: "elsewhere", toolName: "Bash", toolUseId: "other-use", inputJson: {} },
			],
		} as PermissionCallbacks;
		expect(render(preview, { asyncQuestions, permCb }).slotHosts).toBe(semantic);
	});

	it("invalidates only an existing override whose row width changed", async () => {
		const { coordinator } = await fixture();
		const baseline = complete(coordinator);
		const key = baseline.items[0]?.spec.key;
		if (!key) throw new Error("Expected first row");
		const overrides = new Map([[key, 300]]);
		const editingRow = { key };
		widthStamps.current.set(key, 860);
		const initial = render(baseline, { heightOverrides: overrides, editingRow });
		expect(initial.effectiveHeightOverrides).toBe(overrides);
		coordinator.previewWidth(420, view);
		const current = render(complete(coordinator), { heightOverrides: overrides, editingRow });
		expect(current.dynamicRowKeys).toBe(initial.dynamicRowKeys);
		expect(current.effectiveHeightOverrides.size).toBe(0);
		expect(overrides.get(key)).toBe(300);
	});

	it("refreshes modal bytes on a semantic content commit during an active preview", async () => {
		const { coordinator, messages } = await fixture();
		const baseline = complete(coordinator);
		const first = baseline.items[0];
		if (!first) throw new Error("Expected first row");
		const openTarget = resolveItemViewTargets(
			first,
			labels,
			resolveRenderExtra(first.spec),
			true,
		)[0];
		if (!openTarget) throw new Error("Expected markdown fullscreen target");
		const initial = render(baseline, { openTarget });
		coordinator.previewWidth(420, view);
		expect(render(complete(coordinator), { openTarget }).openTargetState).toBe(
			initial.openTargetState,
		);
		const message = messages[0];
		if (!message) throw new Error("Expected first message");
		const text = "Fresh complete modal bytes after the payload landed.";
		expect(
			coordinator.upsertMessage(rowWithElements({ ...message }, [{ type: "text", text }]), view),
		).toBe(true);
		const committed = complete(coordinator);
		expect(committed.semanticItems).not.toBe(baseline.semanticItems);
		expect(committed.semanticManifest).not.toBe(baseline.semanticManifest);
		const refreshed = render(committed, { openTarget });
		expect(refreshed.openTargetState.target?.text).toBe(text);
		expect(refreshed.sourceIdsByKey).not.toBe(initial.sourceIdsByKey);
	});

	it("re-keys semantic metadata on full width, LOD, expansion and language builds", async () => {
		const { coordinator } = await fixture();
		let previous = render(complete(coordinator));
		for (const options of [
			{ ...build, contentWidth: 420, widthBucket: "420" },
			{ ...build, lod: 4 as const },
			{ ...build, isExpanded: () => true },
			{ ...build, labelsRevision: "zh-CN" },
		]) {
			coordinator.rebuild(options, undefined, 260);
			const snapshot = complete(coordinator);
			expect(snapshot.semanticItems).toBe(snapshot.items);
			expect(snapshot.semanticManifest).toBe(snapshot.manifest);
			const current = render(snapshot);
			expect(current.semanticItems).not.toBe(previous.semanticItems);
			expect(current.dynamicRowKeys).not.toBe(previous.dynamicRowKeys);
			expect(current.traceBindingsByKey).not.toBe(previous.traceBindingsByKey);
			expect(current.sourceIdsByKey).not.toBe(previous.sourceIdsByKey);
			previous = current;
		}
	});
});

function productionEffectBefore(marker: string): string {
	const markerIndex = source.indexOf(marker);
	const start = source.lastIndexOf("useEffect(", markerIndex);
	const effect = sliceBracketedRegion(source.slice(start), "useEffect(");
	if (markerIndex < 0 || start < 0 || !effect) throw new Error(`Missing effect: ${marker}`);
	return `${effect};`;
}

it("bounds production row caches through repeated mounts/trims and narrator switches", () => {
	const ref = () => ({ current: new Map<string, unknown>() });
	let closedRequests: ReadonlySet<string> = new Set(["previous-request"]);
	let questionReceipts: MetadataInput["questionReceipts"] = new Map([
		[
			"previous-ask",
			{
				id: "question",
				narratorId: "previous-narrator",
				toolCallId: "previous-ask",
				status: "answered",
			},
		],
	]);
	const state = {
		unknownHeightReporterCacheRef: ref(),
		togglesCacheRef: ref(),
		reflectionTakeOverCacheRef: ref(),
		heightOverrideWidthsRef: ref(),
		// Reader size choices for Mermaid diagrams are cleared with the height overrides.
		mermaidViewMemoryRef: ref(),
		resizeDirtyKeysRef: { current: new Set<string>() },
		pendingTrimSweepRef: { current: true },
		appliedMessageRevisionRef: { current: 10 },
		initialRevisionSyncRef: { current: false },
		textReadingDetachedRef: { current: true },
		loadedTopNarratorRef: { current: "previous-narrator" as string | null },
		setMessageRevision: () => {},
		setClosingRows: () => {},
		setClosedGenUiRequests(update: (previous: ReadonlySet<string>) => ReadonlySet<string>) {
			closedRequests = update(closedRequests);
		},
		setQuestionReceipts(
			update: (previous: MetadataInput["questionReceipts"]) => MetadataInput["questionReceipts"],
		) {
			questionReceipts = update(questionReceipts);
		},
		// A jump still loading history belongs to the narrator that asked for it.
		jumpTokenRef: { current: 4 },
		narratorId: "next-narrator",
	};
	const runtime = {
		retainKeysInPlace,
		useEffect: (effect: () => void) => effect(),
		useCallback: (callback: unknown) => callback,
	};
	const compile = (code: string) =>
		new Function(
			"runtime",
			"state",
			"manifestItems",
			transpiler.transformSync(`
				const { ${Object.keys(runtime).join(", ")} } = runtime;
				const { ${Object.keys(state).join(", ")} } = state;
				${code}
			`),
		);
	const trim = compile(productionEffectBefore("if (!pendingTrimSweepRef.current)"));
	const reset = compile(productionEffectBefore("void narratorId;\n"));
	const rowMaps = [
		state.unknownHeightReporterCacheRef.current,
		state.togglesCacheRef.current,
		state.reflectionTakeOverCacheRef.current,
		state.heightOverrideWidthsRef.current,
	];
	for (let round = 0; round < 8; round++) {
		const keys = Array.from({ length: 80 }, (_, index) => `round-${round}-row-${index}`);
		for (const key of keys) {
			for (const map of rowMaps) if (!map.has(key)) map.set(key, round);
			state.resizeDirtyKeysRef.current.add(key);
		}
		const live = keys.slice(-10).map((itemKey) => ({ itemKey }));
		state.pendingTrimSweepRef.current = true;
		trim(runtime, state, live);
		for (const map of rowMaps) {
			expect(map.size).toBe(10);
			expect([...map.keys()]).toEqual(live.map((item) => item.itemKey));
		}
		expect(state.resizeDirtyKeysRef.current.size).toBe(10);
	}
	state.mermaidViewMemoryRef.current.set("diagram", { mode: "actual" });
	reset(runtime, state, []);
	expect(closedRequests.size).toBe(0);
	expect(questionReceipts.size).toBe(0);
	expect(state.jumpTokenRef.current).not.toBe(4);
	expect(state.mermaidViewMemoryRef.current.size).toBe(0);
	expect(state.textReadingDetachedRef.current).toBe(false);
	expect(state.loadedTopNarratorRef.current).toBeNull();
	for (const map of rowMaps) expect(map.size).toBe(0);
	expect(state.resizeDirtyKeysRef.current.size).toBe(0);
});

it("wires every content-only metadata consumer to semantic items rather than preview geometry", () => {
	// Forms are searched for in the mounted window, itself a slice of the semantic items (the
	// `slotHosts` memo below): never of the preview geometry.
	expect(declaration("permissionSlotByKey", "usePermissionSlots")).toMatch(
		/\brenderItems: (?:slotHosts|semanticItems),/,
	);
	for (const name of [
		"tracePermissionSlotsByKey",
		"compact",
		"askInPassing",
		"traceBindingsByKey",
	]) {
		const call =
			name === "compact"
				? "useVListCompactActions"
				: {
						tracePermissionSlotsByKey: "useTracePermissionSlots",
						askInPassing: "useVListAskInPassing",
						traceBindingsByKey: "useVListTraceBindings",
					}[name];
		expect(declaration(name, call ?? "")).toContain("renderItems: semanticItems");
	}
	for (const name of [
		"slotHosts",
		"truncatedExpandedToolUseIds",
		"openTargetState",
		"dynamicRowKeys",
		"toolRunFrames",
		"specTaskLiveGate",
		"latestTeamStatusKey",
		"interactionsByKey",
		"editingRowIndex",
		"swipeAnchorRowIndex",
	]) {
		const memo = declaration(name, "useMemo");
		expect(memo).toContain("semanticItems");
		expect(memo).not.toMatch(/\brenderItems\b/);
	}
	for (const name of ["interactionsByKey", "sourceIdsByKey"]) {
		const memo = declaration(name, "useMemo");
		expect(memo).toContain("semanticManifestItems");
		expect(memo).not.toMatch(/\bmanifestItems\b/);
	}
});
