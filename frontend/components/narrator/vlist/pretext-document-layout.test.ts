import { beforeAll, describe, expect, it } from "bun:test";
import { messageBody, rowWithElements } from "@shared/narrator-blocks/message-blocks";
import { historyClearedText } from "@shared/storage-retention";
import { MessageSegmentationCache } from "../message/message-segments";
import type { NarratorMsg } from "../narrator-panel-types";
import { recentRunSegmentMessageIds } from "../trace/run-segments";
import type { MeasuredCollapsibleTrace } from "./measure/measure-tool-run";
import { installCanvasStub } from "./measure/test-canvas-stub";
import {
	buildPretextDocumentLayout,
	type BuildPretextDocumentLayoutOptions,
	createLongestPrefixLookup,
} from "./pretext-document-layout";
import { resetWindowChoices } from "./pretext-window-choices";
import {
	type ElementSpec,
	resolveTextExpansionPreference,
	textExpansionStateKey,
} from "./segment-adapter";
import { projectStreamingDocument } from "./streaming-handoff";
import {
	createVListInteractionState,
	isVListTextExpanded,
	resetVListInteractionStateForLod,
	setVListTextExpanded,
	type VListInteractionState,
} from "./vlist-interaction-state";

beforeAll(() => {
	installCanvasStub();
});

function message(id: string, seq: number, role: "user" | "assistant", text: string): NarratorMsg {
	return rowWithElements(
		{
			id,
			narratorId: "n1",
			seq,
			role,
			contentText: text,
			toolCalls: [],
			parentToolUseId: null,
			createdAt: "2026-07-23T00:00:00.000Z",
		},
		[{ type: "text", text }],
	) as unknown as NarratorMsg;
}

describe("compact auxiliary layout", () => {
	const event = rowWithElements(
		{ ...message("background-event", 12, "assistant", ""), role: "sys", origin: "system" },
		[
			{
				type: "system_injection",
				source: "bg_bash",
				modelText: "original model input",
				body: {
					kind: "tasksDone",
					flavor: "bash",
					items: [
						{
							id: "build-job",
							title: "Build",
							status: "completed",
							preview: "log line\n".repeat(80),
						},
					],
				},
			},
		],
	) as unknown as NarratorMsg;
	const build = (lod: 2 | 3 | 5, compact = true, open = false) =>
		buildPretextDocumentLayout([event], {
			layoutRevision: "auxiliary-layout",
			documentRevision: 1,
			lod,
			contentWidth: 640,
			widthBucket: "640",
			compactAuxiliaryContent: compact,
			isRowExpanded: () => open,
		});

	it("uses one short trace row rather than a log bubble and retains exact source ownership", () => {
		const compact = build(2);
		expect(compact.items[0]?.spec.kind).toBe("activity-trace");
		expect(compact.items[0]?.measured.height).toBeLessThan(70);
		expect(compact.manifest.items[0]?.sourceMessageIds).toEqual(["background-event"]);
		const legacy = build(2, false);
		expect(legacy.items[0]?.spec.kind).toBe("injection-bubble");
		expect(legacy.items[0]?.measured.height).toBeGreaterThan(200);
	});

	it("keeps content identity across LOD and opens the same auxiliary card inside a trace", () => {
		const folded = build(2);
		const row = (folded.items[0]?.measured as MeasuredCollapsibleTrace).rows[0];
		const detailed = build(5);
		expect(detailed.items[0]?.spec.kind).toBe("auxiliary-content");
		expect(detailed.items[0]?.spec.unitId).toBe(row?.unitId);
		expect(detailed.manifest.items[0]?.sourceMessageIds).toEqual(["background-event"]);
		const opened = build(2, true, true);
		const openRow = (opened.items[0]?.measured as MeasuredCollapsibleTrace).rows[0];
		expect(openRow?.cardKind).toBe("auxiliary-content");
		expect(openRow?.cardMeasured?.height).toBeGreaterThan(100);
		expect(build(3).items[0]?.measured.height).toBeLessThan(100);
	});
});

function historyFixture(count: number): NarratorMsg[] {
	return Array.from({ length: count }, (_, index) => {
		if (index % 17 === 0) {
			return rowWithElements(
				{
					...message(`compact-${index}`, index, "assistant", ""),
					role: "system",
					contentText: null,
				},
				[
					{
						type: "compact",
						subtype: "plan",
						summary: `Plan checkpoint ${index}\n${"detailed summary ".repeat(30)}`,
					},
				],
			) as unknown as NarratorMsg;
		}
		if (index % 13 === 0) {
			return rowWithElements(
				{
					...message(`tool-${index}`, index, "assistant", ""),
					contentText: null,
					toolCalls: [
						{
							toolUseId: `tool-use-${index}`,
							toolName: "Read",
							inputJson: { file_path: `/workspace/very/long/path/${index}/file.ts` },
							status: "completed",
						},
					],
				},
				[
					{
						type: "tool_use",
						id: `tool-use-${index}`,
						name: "Read",
						input: { file_path: `/workspace/very/long/path/${index}/file.ts` },
						inputJson: { file_path: `/workspace/very/long/path/${index}/file.ts` },
						status: "completed",
					},
				],
			) as unknown as NarratorMsg;
		}
		const role = index % 3 === 0 ? "user" : "assistant";
		const text =
			index % 11 === 0
				? `# Long response ${index}\n\n${"A paragraph with markdown and `code`. ".repeat(120)}`
				: index === count - 1
					? "Streaming tail with a currently partial final sentence"
					: `Message ${index}: ${"content ".repeat((index % 9) + 1)}`;
		return message(`message-${index}`, index, role, text);
	});
}

function reasoningBodyMessage(
	id = "reasoning-body",
	blockId: string | undefined = "reason-body-1",
	structured = true,
): NarratorMsg {
	return rowWithElements(
		{
			...message(id, 1, "assistant", ""),
			...(structured ? { model: "gpt-5.6" } : {}),
		},
		[
			{
				type: "reasoning",
				...(blockId ? { id: blockId } : {}),
				text: `${structured ? "**First**\n\n" : ""}${"long body ".repeat(1000)}`,
			},
		],
	) as unknown as NarratorMsg;
}

function buildReasoningBodyLayout(
	messages: NarratorMsg[],
	state: VListInteractionState,
	lod: 2 | 5,
) {
	return buildPretextDocumentLayout(messages, {
		layoutRevision: "body-lod-regression",
		documentRevision: 1,
		lod,
		widthBucket: "640",
		contentWidth: 640,
		isExpanded: () => true,
		expandedRows: () => [0, 1],
		isRowExpanded: () => true,
		isTextExpanded: (key, bodyKey) => isVListTextExpanded(state, key, bodyKey),
	});
}

/** Mirrors the click's identity resolution, without mounting the query/WS shell. */
function setReasoningBodyExpanded(
	state: VListInteractionState,
	spec: ElementSpec,
	bodyKey: string | undefined,
	expanded: boolean,
) {
	const preference = resolveTextExpansionPreference(spec, bodyKey);
	return setVListTextExpanded(
		state,
		spec.key,
		expanded,
		bodyKey,
		preference.specKey,
		preference.bodyKey ?? null,
	);
}

function traceBodyExpanded(item: { measured: unknown }, index = 0) {
	return (item.measured as MeasuredCollapsibleTrace).rows[index]?.body?.textPreview?.expanded;
}

function activityBody(messages: NarratorMsg[], state: VListInteractionState) {
	const item = buildReasoningBodyLayout(messages, state, 2).items.find(
		(item) => item.spec.kind === "activity-trace",
	);
	if (!item) throw new Error("missing activity trace");
	return item;
}

function reasoningBodies(messages: NarratorMsg[], state: VListInteractionState) {
	return buildReasoningBodyLayout(messages, state, 5).items.filter(
		(item) => item.spec.kind === "reasoning-steps",
	);
}

function reasoningBody(messages: NarratorMsg[], state: VListInteractionState, index = 0) {
	const item = reasoningBodies(messages, state)[index];
	if (!item) throw new Error("missing reasoning steps body");
	return item;
}

function traceBodyKey(item: { measured: unknown }, index = 0): string {
	const key = (item.measured as MeasuredCollapsibleTrace).rows[index]?.key;
	if (!key) throw new Error("missing trace body key");
	return key;
}

describe("buildPretextDocumentLayout", () => {
	it("keeps a durable reasoning step's full body when LOD5 folds into an LOD2 activity row", () => {
		const messages = [reasoningBodyMessage()];
		let state = createVListInteractionState(5);
		const build = (lod: 2 | 5) => buildReasoningBodyLayout(messages, state, lod);
		const high = build(5).items.find((item) => item.spec.kind === "reasoning-steps");
		if (!high) throw new Error("missing reasoning steps");
		state = setVListTextExpanded(
			state,
			high.spec.key,
			true,
			"seg0",
			textExpansionStateKey(high.spec.key, high.spec.lifecycleId),
		);
		expect(
			(build(5).items[0]?.measured as MeasuredCollapsibleTrace).rows[0]?.body?.textPreview
				?.expanded,
		).toBe(true);
		state = resetVListInteractionStateForLod(state, 2);
		const low = build(2).items.find((item) => item.spec.kind === "activity-trace");
		if (!low) throw new Error("missing activity trace");
		expect(traceBodyExpanded(low)).toBe(true);
		const lowBodyKey = traceBodyKey(low);
		expect(lowBodyKey).not.toBe("seg0");
		expect(resolveTextExpansionPreference(low.spec, lowBodyKey)).toEqual({
			specKey: "text-lifecycle:blk:reason-body-1",
			bodyKey: "seg0",
		});
		state = setReasoningBodyExpanded(state, low.spec, lowBodyKey, false);
		expect(traceBodyExpanded(activityBody(messages, state))).toBe(false);
		state = resetVListInteractionStateForLod(state, 5);
		expect(traceBodyExpanded(reasoningBody(messages, state))).toBe(false);
		expect(isVListTextExpanded(state, high.spec.key, "seg0")).toBe(false);
		state = resetVListInteractionStateForLod(state, 2);
		expect(traceBodyExpanded(activityBody(messages, state))).toBe(false);
	});

	it("maps each low-LOD step to its own durable run and slot without changing row identities", () => {
		const long = "long reasoning body ".repeat(600);
		const messages = [
			rowWithElements(
				{
					...message("multi-body", 1, "assistant", ""),
					model: "gpt-5.6",
				},
				[
					{ type: "reasoning", id: "run-a", text: `**A first**\n\n${long}` },
					{ type: "reasoning", id: "run-a-next", text: `**A second**\n\n${long}` },
					{
						type: "tool_use",
						id: "between-runs",
						name: "Read",
						input: { file_path: "/a.ts" },
						status: "completed",
					},
					{
						type: "reasoning",
						id: "run-b",
						text: `**B first**\n\n${long}\n\n**B second**\n\n${long}`,
					},
				],
			),
		] as unknown as NarratorMsg[];
		let state = createVListInteractionState(2);
		const low = activityBody(messages, state);
		const originalRows = (low.measured as MeasuredCollapsibleTrace).rows;
		expect(originalRows).toHaveLength(5);
		expect(low.spec.lifecycleId).toBeUndefined();
		const secondA = traceBodyKey(low, 1);
		const firstB = traceBodyKey(low, 3);
		expect(resolveTextExpansionPreference(low.spec, secondA)).toEqual({
			specKey: "text-lifecycle:blk:run-a",
			bodyKey: "seg1",
		});
		expect(resolveTextExpansionPreference(low.spec, firstB)).toEqual({
			specKey: "text-lifecycle:blk:run-b",
			bodyKey: "seg0",
		});
		// Tool drill-down retains the raw trace/row boundary.
		expect(resolveTextExpansionPreference(low.spec, traceBodyKey(low, 2))).toEqual({
			specKey: low.spec.key,
			bodyKey: traceBodyKey(low, 2),
		});
		state = setReasoningBodyExpanded(state, low.spec, secondA, true);
		state = setReasoningBodyExpanded(state, low.spec, firstB, true);
		const openedLow = activityBody(messages, state);
		expect([0, 1, 3, 4].map((i) => traceBodyExpanded(openedLow, i))).toEqual([
			false,
			true,
			true,
			false,
		]);
		expect(
			(openedLow.measured as MeasuredCollapsibleTrace).rows.map((row) => [
				row.key,
				row.unitId,
				row.identity,
			]),
		).toEqual(originalRows.map((row) => [row.key, row.unitId, row.identity]));
		state = resetVListInteractionStateForLod(state, 5);
		const high = reasoningBodies(messages, state);
		expect(high).toHaveLength(2);
		const [first, second] = high;
		if (!first || !second) throw new Error("missing independent reasoning runs");
		expect([
			traceBodyExpanded(first, 0),
			traceBodyExpanded(first, 1),
			traceBodyExpanded(second, 0),
			traceBodyExpanded(second, 1),
		]).toEqual([false, true, true, false]);
		state = setReasoningBodyExpanded(state, first.spec, "seg1", false);
		state = resetVListInteractionStateForLod(state, 2);
		const closedA = activityBody(messages, state);
		expect(traceBodyExpanded(closedA, 1)).toBe(false);
		expect(traceBodyExpanded(closedA, 3)).toBe(true);
		expect(isVListTextExpanded(state, low.spec.key, secondA)).toBe(false);
	});

	it("maps an untitled reasoning row to the high-LOD direct body slot", () => {
		const messages = [reasoningBodyMessage("plain-body", "durable-plain-body", false)];
		let state = createVListInteractionState(5);
		const highBody = () => {
			const item = buildReasoningBodyLayout(messages, state, 5).items.find(
				(item) => item.spec.kind === "reasoning",
			);
			if (!item) throw new Error("missing plain reasoning body");
			return item;
		};
		const high = highBody();
		state = setReasoningBodyExpanded(state, high.spec, undefined, true);
		state = resetVListInteractionStateForLod(state, 2);
		const low = activityBody(messages, state);
		expect(traceBodyExpanded(low)).toBe(true);
		expect(resolveTextExpansionPreference(low.spec, traceBodyKey(low))).toEqual({
			specKey: "text-lifecycle:blk:durable-plain-body",
			bodyKey: undefined,
		});
		state = setReasoningBodyExpanded(state, low.spec, traceBodyKey(low), false);
		state = resetVListInteractionStateForLod(state, 5);
		expect(highBody().measured.textPreview?.expanded).toBe(false);
		state = setReasoningBodyExpanded(state, low.spec, traceBodyKey(low), true);
		expect(highBody().measured.textPreview?.expanded).toBe(true);
	});

	it("keeps live/persisted step preferences but isolates new blocks reusing synthetic keys", () => {
		let state = createVListInteractionState(5);
		const liveMessages = [reasoningBodyMessage("__streaming__", "durable-live-body")];
		const live = reasoningBody(liveMessages, state);
		expect(live.spec.lifecycleId).toBe("blk:durable-live-body");
		state = setReasoningBodyExpanded(state, live.spec, "seg0", true);
		const liveLow = activityBody(liveMessages, state);
		expect(resolveTextExpansionPreference(liveLow.spec, traceBodyKey(liveLow))).toEqual(
			resolveTextExpansionPreference(live.spec, "seg0"),
		);
		const persistedMessages = [reasoningBodyMessage("persisted-body", "durable-live-body")];
		state = resetVListInteractionStateForLod(state, 2);
		const persisted = activityBody(persistedMessages, state);
		expect(traceBodyExpanded(persisted)).toBe(true);
		// The next live block reuses both the old direct key and run-ordinal row key.
		const nextMessages = [reasoningBodyMessage("__streaming__", "next-live-body")];
		const nextHigh = reasoningBody(nextMessages, state);
		expect(nextHigh.spec.key).toBe(live.spec.key);
		expect(traceBodyExpanded(nextHigh)).toBe(false);
		const nextLow = activityBody(nextMessages, state);
		expect(traceBodyKey(nextLow)).toBe(traceBodyKey(liveLow));
		expect(nextLow.spec.textBodyPreferences).not.toEqual(liveLow.spec.textBodyPreferences);
		state = setReasoningBodyExpanded(state, persisted.spec, traceBodyKey(persisted), false);
		expect(isVListTextExpanded(state, live.spec.key, "seg0")).toBe(false);
		expect(traceBodyExpanded(reasoningBody(persistedMessages, state))).toBe(false);
		state = setReasoningBodyExpanded(state, persisted.spec, traceBodyKey(persisted), true);
		const replacementMessages = [reasoningBodyMessage("persisted-body", "replacement-block")];
		const replacement = activityBody(replacementMessages, state);
		expect(replacement.spec.key).not.toBe(persisted.spec.key);
		expect(traceBodyKey(replacement)).toBe(traceBodyKey(persisted));
		expect(traceBodyExpanded(replacement)).toBe(false);
		state = resetVListInteractionStateForLod(state, 5);
		expect(traceBodyExpanded(reasoningBody(persistedMessages, state))).toBe(true);
		expect(traceBodyExpanded(reasoningBody(nextMessages, state))).toBe(false);
	});

	it("isolates replacement reasoning blocks even when a leading tool keeps the trace and row keys unchanged", () => {
		const messagesFor = (blockId: string) => {
			const msg = reasoningBodyMessage("same-trace", blockId);
			return [
				rowWithElements(
					{
						...msg,
					},
					[
						{
							type: "tool_use",
							id: "leading-tool",
							name: "Read",
							input: { file_path: "/a.ts" },
							status: "completed",
						},
						...messageBody(msg),
					],
				),
			] as unknown as NarratorMsg[];
		};
		let state = createVListInteractionState(2);
		const oldMessages = messagesFor("previous-reasoning");
		const old = activityBody(oldMessages, state);
		const rowKey = traceBodyKey(old, 1);
		state = setReasoningBodyExpanded(state, old.spec, rowKey, true);
		expect(traceBodyExpanded(activityBody(oldMessages, state), 1)).toBe(true);
		const newMessages = messagesFor("replacement-reasoning");
		const next = activityBody(newMessages, state);
		expect(next.spec.key).toBe(old.spec.key);
		expect(traceBodyKey(next, 1)).toBe(rowKey);
		expect(traceBodyExpanded(next, 1)).toBe(false);
		state = resetVListInteractionStateForLod(state, 5);
		expect(traceBodyExpanded(reasoningBody(oldMessages, state))).toBe(true);
		expect(traceBodyExpanded(reasoningBody(newMessages, state))).toBe(false);
	});

	it.each(["", "streaming:reasoning:0"])(
		"does not guess canonical identities for legacy/synthetic block %s",
		(blockId) => {
			const messages = [reasoningBodyMessage("legacy-body", blockId)];
			let state = createVListInteractionState(5);
			const high = reasoningBody(messages, state);
			expect(high.spec.lifecycleId).toBeUndefined();
			state = setReasoningBodyExpanded(state, high.spec, "seg0", true);
			state = resetVListInteractionStateForLod(state, 2);
			const low = activityBody(messages, state);
			expect(low.spec.textBodyPreferences).toBeUndefined();
			expect(traceBodyExpanded(low)).toBe(false);
			expect(resolveTextExpansionPreference(low.spec, traceBodyKey(low))).toEqual({
				specKey: low.spec.key,
				bodyKey: traceBodyKey(low),
			});
			state = setReasoningBodyExpanded(state, low.spec, traceBodyKey(low), true);
			expect(traceBodyExpanded(activityBody(messages, state))).toBe(true);
			state = setReasoningBodyExpanded(state, low.spec, traceBodyKey(low), false);
			state = resetVListInteractionStateForLod(state, 5);
			// Raw high/low legacy scopes intentionally stay separate, with no migration.
			expect(traceBodyExpanded(reasoningBody(messages, state))).toBe(true);
		},
	);

	it("creates one exact layout manifest from the complete ordered message input", () => {
		const built = buildPretextDocumentLayout(
			[message("m0", 0, "user", "hello"), message("m1", 1, "assistant", "# answer\n\nbody")],
			{
				layoutRevision: "layout-1",
				documentRevision: 1,
				lod: 5,
				widthBucket: "860",
				contentWidth: 860,
				topPadding: 16,
				bottomPadding: 16,
				gap: 4,
			},
		);
		expect(built.manifest.items.length).toBeGreaterThan(0);
		expect(built.manifest.items.every((item) => item.height > 0)).toBe(true);
		expect(built.index.totalHeight).toBeGreaterThan(32);
		expect(built.manifest.items.some((item) => item.sourceMessageIds.includes("m0"))).toBe(true);
		expect(built.manifest.items.some((item) => item.sourceMessageIds.includes("m1"))).toBe(true);
	});

	it("reuses communication measurements on rebuild but invalidates receipt labels on language change", () => {
		const input = { id: "worker", message: "hello" };
		const messages = [
			rowWithElements(
				{
					...message("communication-label-cache", 0, "assistant", ""),
					toolCalls: [
						{
							toolUseId: "send-label-cache",
							toolName: "Send",
							status: "success",
							inputJson: input,
						},
					],
				},
				[{ type: "tool_use", id: "send-label-cache", name: "Send", input }],
			),
		] as unknown as NarratorMsg[];
		const build = (language: string, receiptLabel: string) => {
			const result = buildPretextDocumentLayout(messages, {
				layoutRevision: "communication-label-cache",
				documentRevision: 1,
				lod: 5,
				widthBucket: "860",
				contentWidth: 860,
				labelsRevision: language,
				labels: { communicationReceiptLegacy: receiptLabel },
			});
			const row = result.items.find((item) => item.spec.kind === "communication-bubble");
			if (!row) throw new Error("missing communication bubble");
			return row;
		};
		const first = build("en", "Old receipt");
		const rebuilt = build("en", "Old receipt");
		expect(rebuilt.spec.data).not.toBe(first.spec.data);
		expect(rebuilt.measured).toBe(first.measured);
		const translated = build("zh-CN", "旧消息回执");
		expect(translated.spec.key).toBe(first.spec.key);
		expect(translated.measured.height).toBe(first.measured.height);
		expect(translated.measured).not.toBe(first.measured);
		expect(translated.spec.data).toMatchObject({
			labels: { communicationReceiptLegacy: "旧消息回执" },
		});
	});

	it.each(["user", "assistant", "compact", "segment_compact"] as const)(
		"localizes native %s history tombstones before both measurement and rendering without mutating protocol rows",
		(kind) => {
			const marker = historyClearedText("2026-01-01T00:00:00.000Z");
			const element =
				kind === "user" || kind === "assistant"
					? { ...marker }
					: {
							type: kind,
							subtype: "plan",
							status: "completed",
							historyClearVersion: 1,
							historyClearedAt: marker.historyClearedAt,
							summary: marker.text,
						};
			const source = rowWithElements(
				{
					...message(`cleared-${kind}`, 1, "assistant", marker.text),
					role: kind === "user" ? "user" : kind === "assistant" ? "assistant" : "system",
				},
				[element],
			) as unknown as NarratorMsg;
			const nativeBlocks = source.blocks;
			const build = (language: string, label: string) =>
				buildPretextDocumentLayout([source], {
					layoutRevision: `cleared-${kind}`,
					documentRevision: 1,
					lod: 5,
					widthBucket: "300",
					contentWidth: 300,
					labelsRevision: language,
					labels: { historyCleared: label },
					isExpanded: () => true,
				});
			const english = build("en", "History cleared");
			const chinese = build("zh-CN", "历史已清理");
			const projected = JSON.stringify(
				chinese.items.map(({ spec, measured }) => ({ data: spec.data, measured })),
			);
			expect(projected).toContain("历史已清理");
			expect(projected).not.toContain("[History cleared]");
			expect(chinese.items.map(({ spec }) => spec.key)).toEqual(
				english.items.map(({ spec }) => spec.key),
			);
			expect(chinese.items[0].measured).not.toBe(english.items[0].measured);
			expect(source.blocks).toBe(nativeBlocks);
			expect(messageBody(source)[0]).toEqual(element);
			expect(source.contentText).toBe("[History cleared]");
			const rebuilt = build("zh-CN", "历史已清理");
			expect(rebuilt.items[0].measured).toBe(chinese.items[0].measured);
		},
	);

	it("does not translate ordinary user text that resembles a history tombstone", () => {
		const source = message("ordinary-marker-quote", 1, "user", "[History cleared]");
		const result = buildPretextDocumentLayout([source], {
			layoutRevision: "ordinary-marker-quote",
			documentRevision: 1,
			lod: 5,
			widthBucket: "300",
			contentWidth: 300,
			labelsRevision: "zh-CN",
			labels: { historyCleared: "历史已清理" },
		});
		const projected = JSON.stringify(result.items.map(({ spec }) => spec.data));
		expect(projected).toContain("[History cleared]");
		expect(projected).not.toContain("历史已清理");
	});

	it("is deterministic for a 95-message mixed history with long, tool, compact, and tail content", () => {
		const input = historyFixture(95);
		const options = {
			layoutRevision: "layout-mixed-95",
			documentRevision: 95,
			lod: 5 as const,
			widthBucket: "860",
			contentWidth: 860,
			topPadding: 16,
			bottomPadding: 16,
			gap: 4,
		};
		const first = buildPretextDocumentLayout(input, options);
		const second = buildPretextDocumentLayout(input, options);
		expect(second.index.totalHeight).toBe(first.index.totalHeight);
		expect(second.manifest.items).toEqual(first.manifest.items);
		expect(first.manifest.items.some((item) => item.kind === "tool-call")).toBe(true);
		expect(first.manifest.items.some((item) => item.kind === "plan-card")).toBe(true);
		expect(first.manifest.items.some((item) => item.height > 500)).toBe(true);
		expect(first.index.itemIndicesForSourceSeq(94).length).toBeGreaterThan(0);
	});

	it("builds one finite exact manifest for a 451-message history", () => {
		const built = buildPretextDocumentLayout(historyFixture(451), {
			layoutRevision: "layout-mixed-451",
			documentRevision: 451,
			lod: 3,
			widthBucket: "720",
			contentWidth: 720,
			topPadding: 12,
			bottomPadding: 20,
			gap: 4,
		});
		expect(built.manifest.items.length).toBeGreaterThan(0);
		expect(
			built.manifest.items.every((item) => Number.isFinite(item.height) && item.height >= 0),
		).toBe(true);
		expect(built.index.totalHeight).toBeGreaterThan(0);
		expect(built.index.itemIndicesForSourceMessageId("message-450").length).toBeGreaterThan(0);
	});

	it("allows low LOD activity items to span multiple source messages", () => {
		const built = buildPretextDocumentLayout(
			[message("m0", 0, "assistant", "thinking"), message("m1", 1, "assistant", "more thinking")],
			{
				layoutRevision: "layout-l2",
				documentRevision: 2,
				lod: 2,
				widthBucket: "860",
				contentWidth: 860,
			},
		);
		expect(built.manifest.items.length).toBeGreaterThan(0);
		expect(built.manifest.items.every((item) => Number.isFinite(item.height))).toBe(true);
	});

	// ── Source attribution must not depend on document size ─────────────────────
	//
	// The owner lookup used to scan EVERY registered key for each item whose spec
	// key was not an exact match, making a rebuild O(items x keys). That is the
	// budget a live streaming rebuild needs, so the scan was replaced by a
	// probe-by-registered-length lookup. These two tests pin the replacement:
	// attribution stays identical as the document grows, and the growth stays
	// linear rather than quadratic.
	it("attributes derived items to the same source messages regardless of document size", () => {
		const options = {
			layoutRevision: "layout-attr",
			documentRevision: "attr",
			lod: 5 as const,
			widthBucket: "860",
			contentWidth: 860,
			topPadding: 16,
			bottomPadding: 16,
			gap: 4,
		};
		const small = buildPretextDocumentLayout(historyFixture(40), options);
		const large = buildPretextDocumentLayout(historyFixture(240), options);
		const attribution = (built: ReturnType<typeof buildPretextDocumentLayout>) =>
			new Map(built.manifest.items.map((item) => [item.itemKey, [...item.sourceMessageIds]]));
		const smallAttribution = attribution(small);
		const largeAttribution = attribution(large);
		// Every item of the small document also exists in the large one (the fixture
		// is a prefix-stable generator), with byte-identical source attribution.
		expect(smallAttribution.size).toBeGreaterThan(0);
		for (const [itemKey, sourceIds] of smallAttribution) {
			expect(largeAttribution.get(itemKey)).toEqual(sourceIds);
		}
		// No item may fall back to the synthetic `layout:<seq>` placeholder: that is
		// what a failed owner lookup produces.
		for (const item of large.manifest.items) {
			expect(item.sourceMessageIds.some((id) => id.startsWith("layout:"))).toBe(false);
		}
	});

	// ── The pinned latest-tasks card ──────────────────────────────────────────
	//
	// The pin is derived HERE, from the messages being laid out — never accepted as a
	// build option. The shell tracks its own copy for the task-board spinner, but that
	// one is scanned over a different list, so a caller-supplied id could disagree with
	// the document AND (being deliberately kept out of the build deps) never correct
	// itself. These tests pin the derivation, not a passed-in value.
	function tasksToolMessage(id: string, seq: number, toolUseId: string): NarratorMsg {
		return rowWithElements(
			{
				...message(id, seq, "assistant", ""),
				contentText: null,
				toolCalls: [
					{
						toolUseId,
						toolName: "Write",
						inputJson: { file_path: "spec://tasks.json" },
						status: "completed",
					},
				],
			},
			[
				{
					type: "tool_use",
					id: toolUseId,
					name: "Write",
					input: { file_path: "spec://tasks.json" },
					status: "completed",
				},
			],
		) as unknown as NarratorMsg;
	}

	const PIN_OPTIONS = {
		layoutRevision: "layout-pin",
		documentRevision: "pin",
		widthBucket: "860",
		contentWidth: 860,
		topPadding: 16,
		bottomPadding: 16,
		gap: 4,
	};

	it("keeps the LATEST tasks card out of the low-LOD fold, deriving the id itself", () => {
		// Two completed tasks writes: only the second may escape the fold. At L2 every
		// completed call folds into a trace/count, so a standalone `tool-` item can only
		// come from the pin.
		const built = buildPretextDocumentLayout(
			[
				message("m0", 0, "user", "hello"),
				tasksToolMessage("m1", 1, "tu-old"),
				tasksToolMessage("m2", 2, "tu-new"),
			],
			{ ...PIN_OPTIONS, lod: 2 as const },
		);
		const keys = built.manifest.items.map((item) => item.itemKey);
		expect(keys.some((key) => key.includes("tu-new"))).toBe(true);
		// The superseded card is NOT pinned — it folds like any other completed call, so
		// no standalone item carries its id.
		expect(keys.some((key) => key.startsWith("tool-tu-old"))).toBe(false);
	});

	it("moves the pin when a newer tasks write lands (no stale id can persist)", () => {
		const before = buildPretextDocumentLayout([tasksToolMessage("m1", 1, "tu-a")], {
			...PIN_OPTIONS,
			lod: 2 as const,
		});
		const after = buildPretextDocumentLayout(
			[tasksToolMessage("m1", 1, "tu-a"), tasksToolMessage("m2", 2, "tu-b")],
			{ ...PIN_OPTIONS, lod: 2 as const },
		);
		expect(before.manifest.items.some((i) => i.itemKey.includes("tu-a"))).toBe(true);
		const afterKeys = after.manifest.items.map((item) => item.itemKey);
		expect(afterKeys.some((key) => key.includes("tu-b"))).toBe(true);
		expect(afterKeys.some((key) => key.startsWith("tool-tu-a"))).toBe(false);
	});

	it("pins nothing in an outline session (PR 12a): its old tasks card folds like any call", () => {
		const messages = [message("m0", 0, "user", "hello"), tasksToolMessage("m1", 1, "tu-only")];
		const pinned = buildPretextDocumentLayout(messages, { ...PIN_OPTIONS, lod: 2 as const });
		expect(pinned.manifest.items.some((i) => i.itemKey.startsWith("tool-tu-only"))).toBe(true);
		const unpinned = buildPretextDocumentLayout(messages, {
			...PIN_OPTIONS,
			lod: 2 as const,
			pinLatestSpecTasks: false,
		});
		expect(unpinned.manifest.items.some((i) => i.itemKey.startsWith("tool-tu-only"))).toBe(false);
	});

	it("leaves a document with no tasks write untouched (nothing pinned)", () => {
		// The fold gate must be a no-op when the derivation finds nothing: a plain tool
		// run at L2 keeps folding exactly as before.
		const built = buildPretextDocumentLayout(historyFixture(40), {
			...PIN_OPTIONS,
			lod: 2 as const,
		});
		expect(built.manifest.items.length).toBeGreaterThan(0);
		expect(built.manifest.items.some((item) => item.itemKey.startsWith("tool-tool-use-"))).toBe(
			false,
		);
	});

	/**
	 * ⚠️ Reported as "a low LOD swallowed a tool call".
	 *
	 * The pin used to leave the WHOLE tool-run out of the activity fold (the keep set
	 * was expressed in message ids). That run then reached the adapter as a plain
	 * tool-run, where L1/L2 collapse completed calls into a `tool-run-count` — a bare
	 * "tool calls ×N" line naming nothing. So a run of Write(tasks.json) + ShareFile
	 * showed the pinned task board plus an anonymous "×2", and the ShareFile call had
	 * no row anywhere: at L1/L2 it was unreachable, while the same document with no
	 * pin listed it as a named trace row.
	 *
	 * The invariant: at EVERY level, every call is addressable — as its own card, or
	 * as a named row inside a trace. A count line has no rows, so it may never be the
	 * only home of a call.
	 */
	it("keeps every sibling call addressable at low LOD when one is pinned", () => {
		// One run: Write(spec://tasks.json) then ShareFile — the reported shape.
		const runMessage = rowWithElements(
			{
				...message("m-run", 1, "assistant", ""),
				contentText: null,
				toolCalls: [
					{
						toolUseId: "tu-tasks",
						toolName: "Write",
						inputJson: { file_path: "spec://tasks.json" },
						status: "success",
					},
					{
						toolUseId: "tu-share",
						toolName: "ShareFile",
						inputJson: { path: "dist/app.exe" },
						status: "success",
					},
				],
			},
			[
				{
					type: "tool_use",
					id: "tu-tasks",
					name: "Write",
					input: { file_path: "spec://tasks.json" },
				},
				{
					type: "tool_use",
					id: "tu-share",
					name: "ShareFile",
					input: { path: "dist/app.exe" },
				},
			],
		) as unknown as NarratorMsg;

		for (const lod of [1, 2, 3] as const) {
			const built = buildPretextDocumentLayout([runMessage], { ...PIN_OPTIONS, lod });
			// Every place a call can be named: a standalone card's key, or a trace row.
			const named = new Set<string>();
			for (const item of built.items) {
				named.add(item.spec.key);
				const rows = (item.spec.data as { items?: { key?: unknown }[] }).items ?? [];
				for (const row of rows) {
					if (typeof row?.key === "string") named.add(row.key);
				}
			}
			expect(named.has("tool-tu-tasks")).toBe(true);
			// The one that used to disappear behind the count line.
			expect(named.has("tool-tu-share")).toBe(true);
			// And no count line may stand in for it: a `tool-run-count` carries no rows.
			expect(built.items.some((item) => item.spec.kind === "tool-run-count")).toBe(false);
		}
	});
});

describe("committed window layout", () => {
	const file = (id: string, path = `${id}.ts`) => ({
		type: "tool_use",
		name: "Write",
		id,
		input: { file_path: path, content: "const value = 42;\n".repeat(14) },
		status: "completed",
	});
	const assistant = (id: string, seq: number, ...blocks: unknown[]): NarratorMsg =>
		rowWithElements(message(id, seq, "assistant", ""), blocks) as unknown as NarratorMsg;
	const session = (lod: BuildPretextDocumentLayoutOptions["lod"]) => {
		const segmentationCache = new MessageSegmentationCache({ maxMessages: 1 });
		let revision = 0;
		return (rows: NarratorMsg[], overrides?: Partial<BuildPretextDocumentLayoutOptions>) => {
			// Ordinary coordinator builds invalidate the material cache, including
			// builds after HTTP revalidation replaces every row object.
			segmentationCache.invalidate();
			return buildPretextDocumentLayout(rows, {
				layoutRevision: "committed-window",
				documentRevision: ++revision,
				widthBucket: "480",
				contentWidth: 480,
				viewportHeight: 600,
				lod,
				segmentationCache,
				resolveRecentMessageIds: (messages) => recentRunSegmentMessageIds([...messages]),
				resolveToolCategory: () => "file",
				...overrides,
			});
		};
	};
	type Built = ReturnType<typeof buildPretextDocumentLayout>;
	const shape = (built: Built) =>
		built.items.map(({ spec, measured }, i) => ({
			key: spec.key,
			kind: spec.kind,
			unitId: spec.unitId,
			group: spec.morphGroupId,
			height: measured.height,
			owner: built.manifest.items[i]?.sourceMessageIds,
			inRun: spec.opts?.inRun,
			isLast: spec.opts?.isLast,
			rows:
				spec.kind === "activity-trace"
					? (measured as MeasuredCollapsibleTrace).rows.map((row) => row.key)
					: undefined,
		}));

	it("L4 keeps a published file open through recency rotation and fresh objects until a reader change", () => {
		const render = session(4);
		const a = assistant("old-file", 1, file("old-write"));
		const rows = [
			a,
			message("ask2", 2, "user", "next"),
			assistant("mid", 3, file("mid-write")),
			message("ask3", 4, "user", "more"),
		];
		const initial = shape(render(rows))[0];
		const live = assistant("__streaming__", 5, file("latest-write"));
		const settled = [...rows.map((row) => ({ ...row })), { ...live, id: "settled" }];
		expect(shape(render([...rows, live]))[0]).toEqual(initial);
		expect(shape(render(settled))[0]).toEqual(initial);
		const cold = shape(session(4)(settled))[0];
		expect(cold.height).toBeLessThan(initial.height);
		expect(shape(render(settled, { isExpanded: () => false }))[0].height).toBe(cold.height);
		render(settled, { lod: 3 });
		expect(shape(render(settled))[0]).toEqual(cold);
	});

	it("L1 folds initially finished rounds, never the last published round when the next head arrives", () => {
		const render = session(1);
		const rows = [
			message("ask-1", 1, "user", "first"),
			message("step-1", 2, "assistant", "working"),
			assistant("tool-1", 3, file("t1")),
			message("final-1", 4, "assistant", "answer"),
			message("ask-2", 5, "user", "second"),
			message("step-2", 6, "assistant", "not final"),
			assistant("tool-2", 7, file("t2")),
			message("final-2", 8, "assistant", "answer"),
		];
		const initial = shape(render(rows));
		expect(initial.find((row) => row.owner?.includes("step-1"))?.kind).toBe("activity-trace");
		expect(initial.find((row) => row.owner?.includes("step-2"))?.kind).toBe("markdown");
		const next = [
			...rows,
			{ ...message("ask-3", 9, "user", "third"), origin: "assistant" } as NarratorMsg,
		];
		expect(shape(render(next)).slice(0, initial.length)).toEqual(initial);
		expect(shape(render(next.map((row) => ({ ...row })))).slice(0, initial.length)).toEqual(
			initial,
		);
	});

	for (const lod of [1, 2, 3] as const) {
		it(`L${lod} keeps a task board in place through a live pin, hand-off and explicit collapse`, () => {
			const render = session(lod);
			const old = assistant("board-1", 1, file("tasks-a", "spec://tasks.json"));
			const live = assistant("__streaming__", 2, file("tasks-b", "spec://tasks.json"));
			const settled = [old, { ...live, id: "board-2" }];
			const first = shape(render([old]))[0];
			expect(first.key).toBe("tool-tasks-a");
			expect(shape(render([old, live]))[0]).toEqual(first);
			const after = shape(render(settled));
			expect(after[0]).toEqual(first);
			expect(after[1].key).toBe("tool-tasks-b");
			expect(
				shape(render(settled, { isExpanded: (key) => (key === first.key ? false : undefined) }))[0]
					.height,
			).toBeLessThan(first.height);
		});
	}

	it("keeps a prior pin when the task backend resolves or a fork ancestor is prepended; resets only with the document", () => {
		const render = session(2);
		const segmentationCache = new MessageSegmentationCache();
		const opts = { segmentationCache, layoutNarratorId: "fork" };
		const board = assistant("board", 1, file("tasks", "spec://tasks.json"));
		const ancestor = { ...message("ancestor", 0, "user", "inherited"), narratorId: "original" };
		const first = shape(render([board], opts))[0];
		const outline = { ...opts, pinLatestSpecTasks: false };
		expect(shape(render([board], outline))[0]).toEqual(first);
		expect(shape(render([ancestor, board], outline))[1]).toEqual(first);
		const second = assistant("next", 2, file("new-tasks", "spec://tasks.json"));
		expect(shape(render([board, second], outline))[1].kind).toBe("activity-trace");
		resetWindowChoices(segmentationCache);
		expect(shape(render([board], outline))[0].kind).toBe("activity-trace");
		expect(shape(render([board], { ...opts, layoutNarratorId: "other" }))[0]).toEqual(first);
	});

	it("pins the real tasks occurrence, not a later retry id used for a different path", () => {
		const render = session(2);
		const board = assistant("board", 1, file("same", "spec://tasks.json"));
		const other = assistant("different", 2, file("same", "other.ts"));
		const rows = shape(render([board, other]));
		expect(rows.map((r) => r.key)).toEqual(["tool-same", "activity-t:same#1"]);
		expect(rows[0].owner).toEqual([board.id]);
		expect(rows[1].rows).toEqual(["tool-same#1"]);
	});

	for (const lod of [1, 2, 5] as const) {
		it(`L${lod} isolates prepended retries, appended actions and same-message checkpoints`, () => {
			const render = session(lod);
			const a = assistant("retry-a", 2, file("dup"));
			const b = assistant("retry-b", 3, file("dup"));
			const before = shape(render([a, b]));
			if (lod === 5) {
				expect(before.map((row) => [row.key, row.inRun, row.isLast])).toEqual([
					["tool-dup", true, false],
					["tool-dup#dup1", true, true],
				]);
			} else expect(before[0].rows).toEqual(["tool-dup", "tool-dup#1"]);
			const retry = assistant("retry-first", 1, file("dup"));
			const extended = assistant(b.id, 3, ...messageBody(b), file("new-block"));
			const refreshed = [retry, { ...a }, extended];
			const result = shape(render(refreshed));
			expect(result[0].key).toBe(lod === 5 ? "tool-dup#dup2" : "activity-t:dup#2");
			expect(result[0].owner).toEqual([retry.id]);
			expect(result.slice(1, -1)).toEqual(before);
			expect(
				shape(render([...refreshed, assistant("__streaming__", 4, file("stream"))])).slice(0, -1),
			).toEqual(result);
			expect(shape(render(refreshed.map((row) => ({ ...row }))))).toEqual(result);
			// Returning to a disjoint window releases the previous occurrence counters.
			render([message("elsewhere", 100, "user", "another window")]);
			expect(shape(render([retry]))[0].key).toBe(before[0].key);
		});
	}

	for (const lod of [2, 5] as const) {
		it(`L${lod} keeps a projected live retry distinct and hands its key to the correct ledger row`, () => {
			const render = session(lod);
			const old = assistant("old", 1, { ...file("reused"), tcId: "ledger-1" });
			const active = assistant("__streaming__", 2, {
				...file("reused"),
				tcId: "ledger-2",
				status: "running",
			});
			const done = assistant("new", 2, { ...file("reused"), tcId: "ledger-2" });
			const first = shape(render([old]))[0];
			const projected = (rows: NarratorMsg[]) => [...projectStreamingDocument(rows, active)];
			const live = shape(render(projected([old])));
			const finished = shape(render(projected([old, done])));
			expect(live[0]).toEqual(first);
			expect(finished[0]).toEqual(first);
			expect(live[1].key).toBe(lod === 2 ? "activity-t:reused#1" : "tool-reused#dup1");
			expect(finished.map((r) => r.key)).toEqual(live.map((r) => r.key));
			expect(finished[1].owner).toEqual([done.id]);
		});
	}

	it("keeps reasoning row ordinals on prepend and reuses defaults on projected streaming deltas", () => {
		const render = session(2);
		let scans = 0;
		const opts = {
			resolveRecentMessageIds: (rows: readonly NarratorMsg[]) => {
				scans++;
				return recentRunSegmentMessageIds([...rows]);
			},
		};
		const reasoning = { type: "reasoning", id: "reason-id", text: "**Review**\n\nAnalyzing" };
		const rows = [assistant("reason", 2, reasoning), assistant("after", 3, file("action"))];
		const first = shape(render(rows, opts));
		expect(first[0].key).toBe("activity-r:reason-id");
		for (let i = 0; i < 3; i++) {
			const live = assistant("__streaming__", 4, { ...reasoning, id: "live", text: `frame ${i}` });
			expect(shape(render([...rows.map((row) => ({ ...row })), live], opts)).slice(0, -1)).toEqual(
				first,
			);
		}
		expect(scans).toBe(1);
		const earlier = assistant("earlier", 1, reasoning);
		const extended = shape(render([earlier, ...rows], opts));
		expect(extended.slice(1)).toEqual(first);
		expect(extended[0].key).toBe("activity-r:reason-id#1");
		expect(extended[0].owner).toEqual([earlier.id]);
	});

	it("keeps a trace and its open row when a checkpoint inserts a retry before it", () => {
		const render = session(2);
		const own = { ...file("again"), tcId: "second-ledger" };
		const retry = { ...file("again"), tcId: "first-ledger" };
		const open = {
			isRowExpanded: (key: string, row: string) =>
				key === "activity-t:again" && row === "tool-again",
		};
		const initial = shape(render([assistant("same-row", 1, own)], open));
		const after = shape(render([assistant("same-row", 1, retry, own)], open));
		expect(after.slice(1)).toEqual(initial);
		expect(after[0].key).toBe("activity-t:again#1");
		expect(after[0].height).toBeLessThan(initial[0].height);
	});

	it("preserves a visible ExitPlanMode when the plan compact arrives on another page", () => {
		const render = session(5);
		const exit = assistant("exit", 1, {
			type: "tool_use",
			name: "ExitPlanMode",
			id: "plan",
			input: { plan: "proposal" },
			status: "completed",
		});
		const compact = {
			...assistant("compact", 2, { type: "compact", subtype: "plan", summary: "approved" }),
			role: "system",
		} as NarratorMsg;
		const first = shape(render([exit]))[0];
		expect(first.key).toBe("tool-plan");
		expect(shape(render([exit, compact]))[0]).toEqual(first);
		expect(shape(render([{ ...exit }, { ...compact }]))[0]).toEqual(first);
		expect(shape(session(5)([exit, compact])).map((row) => row.key)).not.toContain(first.key);
	});

	it("does not publish choices from a layout that failed to measure", () => {
		const render = session(2);
		const a = assistant("failed", 1, file("first"));
		const b = assistant("success", 2, file("second"));
		expect(() =>
			render([a], {
				measure: () => {
					throw new Error("measure rejected");
				},
			}),
		).toThrow("measure rejected");
		expect(shape(render([a, b]))[0].rows).toEqual(["tool-first", "tool-second"]);
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// Owner attribution complexity
//
// The rebuild used to resolve each derived spec key by scanning EVERY registered
// owner key — O(items x keys), ~38ms of a ~49ms rebuild at 1600 items, i.e. the
// whole budget a live streaming rebuild needs.
//
// These tests guard the replacement DETERMINISTICALLY. A timing assertion was
// tried first and rejected: measured standalone, the old scan's 200 -> 800 cost
// ratio is ~4.3x and the new lookup's ~2.0x, so any threshold loose enough to
// survive CI noise also passes the bug. The invariant that actually separates them
// is the per-item PROBE COUNT, which is exact and clock-free.
// ─────────────────────────────────────────────────────────────────────────────
describe("createLongestPrefixLookup", () => {
	/** Owner keys in the shapes buildSourceResolver registers. */
	function ownerRegistry(count: number): Map<string, string> {
		const registry = new Map<string, string>();
		for (let index = 0; index < count; index++) {
			if (index % 13 === 0) {
				const toolKey = `tool-tool-use-${index}`;
				registry.set(toolKey, toolKey);
				registry.set(`toolrun-summary-${toolKey}`, toolKey);
				registry.set(`toolrun-count-${toolKey}`, toolKey);
				continue;
			}
			registry.set(`message-${index}`, `message-${index}`);
		}
		return registry;
	}

	/** The previous implementation, kept here purely as the equivalence oracle. */
	function scanEveryKey(registry: ReadonlyMap<string, string>, specKey: string) {
		let ownerKey = "";
		for (const key of registry.keys()) {
			if (key.length > ownerKey.length && specKey.startsWith(key)) ownerKey = key;
		}
		return ownerKey ? registry.get(ownerKey) : undefined;
	}

	it("returns the same owner as a full scan for every derived key shape", () => {
		const registry = ownerRegistry(120);
		const lookup = createLongestPrefixLookup(registry);
		const probes: string[] = [];
		for (let index = 0; index < 120; index++) {
			if (index % 13 === 0) {
				probes.push(`tool-tool-use-${index}`, `tool-tool-use-${index}#dup1`);
				probes.push(`toolrun-summary-tool-tool-use-${index}`);
				continue;
			}
			probes.push(`message-${index}`, `message-${index}-b0`, `message-${index}-b11`);
		}
		// Plus the shapes that must resolve to NOTHING.
		probes.push("", "m", "unknown-key", "message-", "tool-", "activity-nope-0");
		for (const specKey of probes) {
			expect(lookup.resolve(specKey)).toBe(scanEveryKey(registry, specKey));
		}
	});

	it("prefers the longest registered prefix when owner keys nest", () => {
		// `tool-tX` is a prefix of `tool-tXY`: a derived key of the longer id must
		// not be attributed to the shorter one.
		const registry = new Map([
			["tool-tX", "short"],
			["tool-tXY", "long"],
		]);
		const lookup = createLongestPrefixLookup(registry);
		expect(lookup.resolve("tool-tXY#dup1")).toBe("long");
		expect(lookup.resolve("tool-tX#dup1")).toBe("short");
	});

	it("bounds per-item probes by key SHAPE, not by document size", () => {
		// This is the complexity claim: the probe count per lookup is the number of
		// distinct registered key lengths, which is a property of the key shapes. A
		// 4x larger document must not widen it. (The old scan's per-item cost was
		// the full key count, which grows ~4x here.)
		const small = createLongestPrefixLookup(ownerRegistry(200));
		const large = createLongestPrefixLookup(ownerRegistry(800));
		expect(large.probeLengths.length).toBeLessThanOrEqual(small.probeLengths.length + 2);
		// And the bound must be far below the registry size it replaced.
		expect(large.probeLengths.length * 8).toBeLessThan(ownerRegistry(800).size);
	});
});
