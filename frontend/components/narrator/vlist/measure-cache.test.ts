/**
 * measure-cache.test.ts — Verifies the measurement cache for correctness.
 *
 * Tests:
 * 1. Same inputs → cache hit, identical result.
 * 2. Different contentWidth / lod / opts → cache miss, fresh measurement.
 * 3. Streaming keys are never cached.
 * 4. Bulk-clear fires at ceiling (bounded memory).
 * 5. Integration: computeVListLayout uses cache, reducing actual measure calls.
 * 6. Large-window regression: 6000+ items still fully cached, no thrash.
 */

import { beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { rowWithElements } from "@shared/narrator-blocks/message-blocks";
import { installCanvasStub } from "./measure/test-canvas-stub";

beforeAll(() => {
	installCanvasStub();
});

describe("text preview cache keys", () => {
	it("budgets the full preview source and nested trace bodies, not visible geometry", async () => {
		const { retainedBodySourceChars, MeasureCache } = await import("./measure-cache");
		const sourceText = "x".repeat(200);
		const stub = {
			height: 20,
			blocks: [],
			frame: { blocks: [], contentHeight: 20, usedWidth: 10 },
			contentWidth: 10,
			usedWidth: 10,
		};
		const body = { ...stub, textPreview: { sourceText } };
		expect(retainedBodySourceChars(body)).toBe(200);
		expect(retainedBodySourceChars({ rows: [{ body }] })).toBe(200);
		const cache = new MeasureCache(100, 100);
		cache.set("oversized-preview", body as never);
		expect(cache.size).toBe(0);
	});

	it("invalidates hydration hidden behind an identical communication preview", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const data = (text: string, truncated: boolean) => ({
			message: "prefix",
			messageTruncated: true,
			messageBody: { text, textTruncated: truncated },
		});
		expect(extractDataRevision(data("prefix first", true))).not.toBe(
			extractDataRevision(data("prefix second", false)),
		);
	});

	it("re-keys a meta row when only its progress bar moves", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const data = (completed: number, currentItem: string) => ({
			detail: {
				kind: "sections",
				sections: [
					{
						key: "meta.progress",
						body: {
							kind: "meta-rows",
							rows: [
								{
									text: "",
									progress: {
										ratio: completed / 3,
										percent: Math.round((completed / 3) * 100),
										figures: [`${completed}/3`, currentItem],
									},
								},
							],
						},
					},
				],
			},
		});
		const base = extractDataRevision(data(1, "batch-2"));
		expect(extractDataRevision(data(1, "batch-2"))).toBe(base);
		expect(extractDataRevision(data(2, "batch-2"))).not.toBe(base);
		expect(extractDataRevision(data(1, "batch-3"))).not.toBe(base);
	});

	it("keys direct text expansion independently from card expansion", async () => {
		const { buildCacheKey } = await import("./measure-cache");
		const key = (opts: Record<string, unknown>) => buildCacheKey("body", "reasoning", 400, 5, opts);
		expect(key({ expanded: true, textExpanded: false })).not.toBe(
			key({ expanded: true, textExpanded: true }),
		);
	});

	it("treats trace body keys as a set without comma or ordering collisions", async () => {
		const { buildCacheKey } = await import("./measure-cache");
		const key = (keys: string[]) =>
			buildCacheKey("trace", "activity-trace", 400, 2, { textExpandedKeys: keys });
		expect(key(["b", "a"])).toBe(key(["a", "b", "a"]));
		expect(key(["a,b"])).not.toBe(key(["a", "b"]));
		expect(key(["0"])).not.toBe(key(["1"]));
	});

	it("invalidates same-length edits to a trace's original body", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const data = (body: string) => ({ steps: [{ key: "seg0", title: "step", body }] });
		expect(extractDataRevision(data("first"))).not.toBe(extractDataRevision(data("other")));
	});

	it("remeasures an open reasoning card as translations arrive at the same document revision", async () => {
		const { measureElementCached } = await import("./registry");
		const text = "First.\n\nSecond.";
		const measure = (translatedText?: string) =>
			measureElementCached(
				"reasoning",
				{ text, translatedText },
				420,
				5,
				{ expanded: true },
				"reasoning-translation-cache",
				1,
			);
		const original = measure();
		const partial = measure("第一。\n\nSecond.");
		const complete = measure("第一。\n\n第二。");
		expect(original).toMatchObject({ displayText: text, hasTranslationToggle: false });
		expect(partial).toMatchObject({ displayText: "第一。\n\nSecond.", hasTranslationToggle: true });
		expect(complete).toMatchObject({ displayText: "第一。\n\n第二。", hasTranslationToggle: true });
		expect(measure("第一。\n\n第二。")).toBe(complete);
	});
});

describe("mixed action-card append cache locality", () => {
	it.each(["tool", "search", "generation", "subagent"])(
		"append after a %s tail invalidates only that tail and the new card",
		async (tail) => {
			const { segmentMessages } = await import("../message/message-segments");
			const { adaptSegments } = await import("./segment-adapter");
			const { measureCache } = await import("./measure-cache");
			const { measureElementCached } = await import("./registry");
			const tool = (id: string, name = "Read") => ({
				type: "tool_use",
				id,
				name,
				status: "success",
				inputJson: { file_path: "a.ts", prompt: "inspect" },
			});
			const search = { type: "web_search", query: "layout", status: "completed" };
			const generation = { type: "image_generation", status: "completed", width: 320, height: 160 };
			const tails = {
				tool: tool("tail"),
				search,
				generation,
				subagent: tool("tail-agent", "Agent"),
			};
			function msg(id: string, contentJson: Record<string, unknown>[]) {
				return rowWithElements(
					{
						id,
						role: "assistant",
						toolCalls: [],
						parentToolUseId: null,
					},
					contentJson,
				) as unknown as import("../narrator-panel-types").NarratorMsg;
			}
			const messages = [
				msg("stable", [tool("read"), search, generation, tool("agent", "Agent")]),
				msg("tail", [tails[tail as keyof typeof tails]]),
			];
			const adapt = (source: typeof messages) =>
				adaptSegments(
					segmentMessages(source) as unknown as import("./segment-adapter").AdapterSegment[],
					{ lod: 5 },
				);
			const measure = (spec: import("./segment-adapter").ElementSpec) =>
				measureElementCached(spec.kind, spec.data, 860, 5, spec.opts, spec.key, "stable-document");
			measureCache.clear();
			try {
				const before = adapt(messages);
				const measuredBefore = before.map(measure);
				expect(measureCache.misses).toBe(5);
				const after = adapt([...messages, msg("appended", [tool("new-tool")])]);
				const measuredAfter = after.map(measure);
				expect(measureCache.hits).toBe(4);
				expect(measureCache.misses).toBe(7);
				for (let i = 0; i < 4; i++) {
					expect(after[i]).toEqual(before[i]);
					expect(measuredAfter[i]).toBe(measuredBefore[i]);
				}
				expect(before[4]?.opts).toMatchObject({ inRun: true, isLast: true });
				expect(after[4]?.opts).toMatchObject({ inRun: true, isLast: false });
				expect(measuredAfter[4]).not.toBe(measuredBefore[4]);
				expect(after[5]?.opts).toMatchObject({ inRun: true, isLast: true });
				expect(after.map(measure)).toEqual(measuredAfter);
				expect(measureCache.misses).toBe(7);
				expect(measureCache.hits).toBe(10);
			} finally {
				measureCache.clear();
			}
		},
	);
});

describe("chat grouped-header cached measurements", () => {
	it("remeasures a grouped row when a tail reload makes it the first row", async () => {
		const { measureCache } = await import("./measure-cache");
		const { measureElementCached, VLIST_REGISTRY } = await import("./registry");
		const { adaptSegment } = await import("./segment-adapter");
		const adapt = (omitHeader: boolean) => {
			const spec = adaptSegment(
				{
					kind: "message",
					msg: rowWithElements(
						{
							id: "stable-chat-message",
							role: "user",
							omitHeader,
						},
						[{ type: "text", text: "Unchanged body" }],
					),
				},
				{ lod: 5 },
			)[0];
			if (!spec) throw new Error("missing user bubble spec");
			return spec;
		};
		const measure = (spec: import("./segment-adapter").ElementSpec) =>
			measureElementCached(spec.kind, spec.data, 600, 5, spec.opts, spec.key, "chat:0");
		measureCache.clear();
		try {
			const grouped = adapt(true);
			const first = measure(grouped);
			const withHeader = adapt(false);
			expect(withHeader.key).toBe(grouped.key);
			const second = measure(withHeader);
			expect(second).not.toBe(first);
			expect(second.height).toBeGreaterThan(first.height);
			expect(second).toEqual(
				VLIST_REGISTRY[withHeader.kind].measure(withHeader.data, 600, 5, withHeader.opts),
			);
			expect(measure(adapt(false))).toBe(second);
			const regrouped = measure(adapt(true));
			expect(regrouped).not.toBe(second);
			expect(regrouped.height).toBe(first.height);
			expect(measureCache.misses).toBe(3);
			expect(measureCache.hits).toBe(1);
		} finally {
			measureCache.clear();
		}
	});

	it("normalizes effective defaults and invalidates a change of body format", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const base = { role: "user", text: "**same body**" };
		const initial = extractDataRevision(base);
		expect(extractDataRevision({ ...base, hasHeader: true, bodyFormat: "plain" })).toBe(initial);
		expect(extractDataRevision({ ...base, hasHeader: false })).not.toBe(initial);
		expect(extractDataRevision({ ...base, bodyFormat: "markdown" })).not.toBe(initial);
	});
});

describe("ask-in-passing cached measurements", () => {
	beforeEach(async () => {
		const { measureCache } = await import("./measure-cache");
		measureCache.clear();
	});

	it("remeasures variant transitions and equal-length questions under a stable row/document key", async () => {
		const { measureCache } = await import("./measure-cache");
		const { measureElementCached, VLIST_REGISTRY } = await import("./registry");
		const { adaptSegment } = await import("./segment-adapter");
		const adapt = (status: string, question: string) => {
			const spec = adaptSegment(
				{
					kind: "message",
					msg: rowWithElements(
						{
							id: "stable-aip-message",
							role: "system",
						},
						[{ type: "ask_in_passing", status, question }],
					),
				},
				{ lod: 5 },
			)[0];
			if (!spec) throw new Error("missing ask-in-passing spec");
			return spec;
		};
		const initial = adapt("pending", "Why?");
		let previous: unknown;
		for (const [status, question] of [
			["pending", "Why?"],
			["resolved", "Why?"],
			["resolved", "How?"],
			["pending", "How?"],
		] as const) {
			const spec = adapt(status, question);
			expect(spec.key).toBe(initial.key);
			expect(spec.data).toEqual({ kind: status, question });
			const measure = (data: unknown) =>
				measureElementCached(spec.kind, data, 600, 5, spec.opts, spec.key, "stable-doc");
			const measured = measure(spec.data);
			expect(measured).not.toBe(previous);
			expect(measured).toEqual(VLIST_REGISTRY[spec.kind].measure(spec.data, 600, 5, spec.opts));
			expect(measured.blocks[0]?.kind).toBe(status === "pending" ? "fixed" : "inline");
			expect(measure({ kind: status, question })).toBe(measured);
			expect(measureCache.size).toBe(1);
			previous = measured;
		}
		expect(measureCache.misses).toBe(4);
		expect(measureCache.hits).toBe(4);
		measureCache.clear();
	});

	it("invalidates an optional navigation target supplied directly to the registry", async () => {
		const { measureCache } = await import("./measure-cache");
		const { measureElementCached } = await import("./registry");
		const measure = (targetNarratorId?: string) =>
			measureElementCached(
				"ask-in-passing",
				{ kind: "resolved", question: "Why?", targetNarratorId },
				600,
				5,
				undefined,
				"stable-aip",
				"stable-doc",
			);
		let previous = measure();
		for (const target of ["target-a", "target-b", undefined]) {
			const next = measure(target);
			expect(next).not.toBe(previous);
			expect(next).toEqual(previous);
			expect(measure(target)).toBe(next);
			previous = next;
		}
		measureCache.clear();
	});
});

describe("trace inspector refs in cached measurements", () => {
	it("replaces changed PK/message/attempt refs without changing geometry or remeasuring identical refs", async () => {
		const { measureCache } = await import("./measure-cache");
		const { measureElementCached } = await import("./registry");
		const { adaptActivityUnit } = await import("./segment-adapter");
		measureCache.clear();
		const initial = { toolCallId: "row", messageId: "message", executionAttempt: 1 };
		const measure = (ref = initial) => {
			const spec = adaptActivityUnit(
				[
					{
						kind: "tool",
						blockIndex: 0,
						isSubagent: false,
						msg: rowWithElements({ id: ref.messageId, role: "assistant" }, []),
						tc: {
							id: ref.toolCallId,
							executionAttempt: ref.executionAttempt,
							toolUseId: "same-provider",
							toolName: "Bash",
							status: "success",
							inputJson: { command: "same" },
							outputJson: "same",
						},
					},
				],
				"stable-trace",
				{ lod: 2 },
			);
			return measureElementCached(
				"activity-trace",
				spec.data,
				600,
				2,
				spec.opts,
				spec.key,
				"stable-doc",
			) as import("./measure/measure-tool-run").MeasuredCollapsibleTrace;
		};
		const first = measure();
		for (const ref of [
			{ ...initial, toolCallId: "new-row" },
			{ ...initial, messageId: "cow-message" },
			{ ...initial, executionAttempt: 2 },
		]) {
			const next = measure(ref);
			expect(next).not.toBe(first);
			expect(next.height).toBe(first.height);
			expect(next.blocks).toEqual(first.blocks);
			expect(next.rows[0]?.identity?.toolDetailRef).toEqual(ref);
			expect(measure({ ...ref })).toBe(next);
		}
		measureCache.clear();
	});
});

describe("bounded source retention", () => {
	it("replaces prior live source revisions at one geometry while retaining same-frame hits", async () => {
		const { measureCache } = await import("./measure-cache");
		const { measureElementCached } = await import("./registry");
		const { classifyToolDetail } = await import("@shared/pretext-layout/tool-detail");
		measureCache.clear();
		for (let i = 0; i < 220; i++) {
			const data = {
				toolName: "Edit",
				summary: "live",
				category: "file",
				status: "running",
				isStreaming: true,
				detail: classifyToolDetail({
					toolUseId: "source-retention",
					toolName: "Edit",
					category: "file",
					status: "running",
					isStreaming: true,
					inputJson: {
						_streamingFieldName: "new_string",
						_streamingFieldValue: `value ${i}\n${"more\n".repeat(40)}`,
						_streamingFields: { old_string: "old" },
					},
				}),
			};
			const result = measureElementCached(
				"tool-call",
				data,
				600,
				5,
				{ opened: true },
				"tool-source-retention",
				"stable-doc",
			);
			expect(measureCache.size).toBe(1);
			expect(measureCache.retainedSourceChars).toBeLessThan(2000);
			expect(
				measureElementCached(
					"tool-call",
					data,
					600,
					5,
					{ opened: true },
					"tool-source-retention",
					"stable-doc",
				),
			).toBe(result);
		}
		measureCache.clear();
	});

	it("bounds retained source characters without LRU thrashing the admitted cohort", async () => {
		const { MeasureCache } = await import("./measure-cache");
		const cache = new MeasureCache(100, 400);
		const element = (chars: number) =>
			({
				height: 20,
				blocks: [],
				frame: null,
				contentWidth: 600,
				detail: {
					sections: [{ measuredBody: { model: { kind: "capped", text: "x".repeat(chars) } } }],
				},
			}) as never;
		const first = element(240);
		cache.set("a.1", first, "a");
		for (let i = 0; i < 20; i++) {
			cache.set("b", element(240), "b");
			expect(cache.get("a.1")).toBe(first);
		}
		expect(cache.size).toBe(1);
		expect(cache.retainedSourceChars).toBe(240);
		cache.set("a.2", element(390), "a");
		expect(cache.get("a.1")).toBeUndefined();
		expect(cache.retainedSourceChars).toBe(390);
		cache.clear();
		expect(cache.retainedSourceChars).toBe(0);
	});

	it("accounts for retained Diff sources in nested/subagent measured bodies", async () => {
		const { retainedBodySourceChars } = await import("./measure-cache");
		const body = {
			model: {
				kind: "capped",
				text: "copy",
				diffDocument: { oldSource: { text: "old" }, newSource: { text: "new!" } },
			},
		};
		expect(
			retainedBodySourceChars({
				promptMeasured: body,
				rows: [{ cardMeasured: { resultMeasured: body } }],
			}),
		).toBe(22);
	});
});

describe("canonical body revision", () => {
	it("re-keys fixed-height headers when canonical delivery state changes", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const base = {
			role: "user",
			text: "queued input",
			deliveryId: "delivery-1",
			deliveryKind: "user_input",
			deliveryState: "queued",
		};
		expect(extractDataRevision(base)).not.toBe(
			extractDataRevision({ ...base, deliveryState: "materialized" }),
		);
		expect(extractDataRevision(base)).not.toBe(
			extractDataRevision({ ...base, deliveryId: "delivery-2" }),
		);
	});

	it("re-keys injection speaker/body passthroughs for same-id edits", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const base = {
			markdown: "hello",
			modelFacing: "hello",
			speaker: "worker",
			source: "subagent_message",
		};
		expect(extractDataRevision(base)).not.toBe(
			extractDataRevision({ ...base, markdown: "updated" }),
		);
		expect(extractDataRevision(base)).not.toBe(
			extractDataRevision({ ...base, speaker: "reviewer" }),
		);
	});

	it("tracks format/live/source/range/revision even with identical painted text", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const { createSourceText } = await import("@shared/pretext-layout/source-text");
		const body = {
			...bodyFixture("input.prompt", "same"),
			range: createSourceText("same", { epoch: "one" }).range,
		};
		const revision = (over: Record<string, unknown> = {}) =>
			extractDataRevision({
				detail: {
					kind: "sections",
					sections: [{ key: "input.prompt", body: { ...body, ...over } }],
				},
			});
		for (const over of [
			{ format: "markdown" },
			{ live: true },
			{ source: "input.message" },
			{ revision: 2 },
			{ range: { ...body.range, epoch: "two" } },
			{ range: { ...body.range, startOffset: 2, startColumn: 2 } },
		]) {
			expect(revision(over)).not.toBe(revision());
		}
	});

	it("re-keys when an Await meta-rows identity line appears mid-wait", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const detail = (rows: unknown[]) => ({
			detail: {
				kind: "sections",
				sections: [{ key: "meta.await", body: { kind: "meta-rows", rows } }],
			},
		});
		// The row APPEARING changes the card's height, so the key must move even
		// though the call's status is still `running`.
		expect(extractDataRevision(detail([]))).not.toBe(
			extractDataRevision(detail([{ text: "", identity: "g2GQj-mTWJqSPaaAqG_Ud" }])),
		);
		// A same-length id swap repaints the cached payload, so it re-keys too.
		expect(extractDataRevision(detail([{ text: "", identity: "g2GQj-mTWJqSPaaAqG_Ud" }]))).not.toBe(
			extractDataRevision(detail([{ text: "", identity: "h3HRk-nUXKrTBpBhR_Ve" }])),
		);
	});

	it("keys source focus, never a viewport projection or reading state", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const { createDiffDocument } = await import("@shared/pretext-layout/diff-core");
		const doc = createDiffDocument({ oldText: "old", newText: "new" });
		const body = { ...bodyFixture("output.main", "same"), format: "diff", diffDocument: doc };
		const revision = (diffDocument = doc, extras: Record<string, unknown> = {}) =>
			extractDataRevision({
				detail: {
					kind: "sections",
					sections: [{ key: "input.edit", body: { ...body, diffDocument, ...extras } }],
				},
			});
		expect(revision({ ...doc, focus: { ...doc.focus!, column: 1 } })).not.toBe(revision());
		expect(revision({ ...doc, revision: `${doc.revision}-next` })).not.toBe(revision());
		expect(
			revision(doc, {
				scrollTop: 400,
				following: false,
				readingAnchor: { row: 200 },
				projection: { startRow: 500, lines: ["viewport-only"] },
			}),
		).toBe(revision());
	});

	it("uses the same body revision for standalone and drilled-in subagent cards", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const card = { agentType: "send", promptBody: bodyFixture("input.prompt", "same") };
		const changed = { ...card, promptBody: { ...card.promptBody, live: true } };
		expect(extractDataRevision(changed)).not.toBe(extractDataRevision(card));
		expect(extractDataRevision({ items: [{ key: "row", card: changed }] })).not.toBe(
			extractDataRevision({ items: [{ key: "row", card }] }),
		);
	});
});

describe("bounded immutable text signatures", () => {
	beforeEach(async () => {
		const { measureCache } = await import("./measure-cache");
		measureCache.clear();
	});

	it("preserves the original UTF-16/FNV signature on cold and warm paths", async () => {
		const { MeasureCache } = await import("./measure-cache");
		const cache = new MeasureCache(10);
		// Fixed pre-optimization results, including the sampling and admission boundaries.
		const cases: [string, string][] = [
			["", "0.ztntfp"],
			["unchanged", "9.1ufp29q"],
			["历史正文", "4.1r1v6oz"],
			["a".repeat(512), "512.6a1fph"],
			["a".repeat(513), "513.is5zjg"],
			["b".repeat(2048), "2048.yqoan9"],
			["\ud83d\ude42\ud800x", "4.13mfu1y"],
			["z".repeat(2_000_000), "2000000.1jkoc6l"],
		];
		for (const [text, signature] of cases) {
			expect(cache.signatureForText(text)).toBe(signature);
			expect(cache.signatureForText(text)).toBe(signature);
		}
	});

	it("reuses text across newly adapted data but detects same-length edits", async () => {
		const { extractDataRevision, measureCache } = await import("./measure-cache");
		const data = { text: "unchanged" };
		const sampling = spyOn(String.prototype, "charCodeAt");
		try {
			const original = extractDataRevision(data);
			const coldReads = sampling.mock.calls.length;
			expect(coldReads).toBe(data.text.length);
			const adaptedAgain = extractDataRevision({ ...data });
			const warmReads = sampling.mock.calls.length;
			expect(adaptedAgain).toBe(original);
			expect(warmReads).toBe(coldReads);
			data.text = "UNCHANGED";
			expect(extractDataRevision(data)).not.toBe(original);
			expect(sampling.mock.calls.length).toBe(coldReads + data.text.length);
			expect(measureCache.textSignatureEntries).toBe(2);
		} finally {
			sampling.mockRestore();
		}
	});

	it("still reads mutable status, nested body/range, permissions and trace identities", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const { createSourceText } = await import("@shared/pretext-layout/source-text");
		const body = {
			...bodyFixture("output.main", "aaaa bbbb"),
			range: { ...createSourceText("aaaa bbbb", { epoch: "epoch-one" }).range },
		};
		const row = {
			key: "row-one",
			title: "same title",
			bodyText: "same body",
			identity: { toolDetailRef: { toolCallId: "call-one", messageId: "message-one" } },
		};
		const data = {
			status: "running",
			timeoutMs: 1000,
			truncatedLeafCount: 1,
			detail: { kind: "sections", sections: [{ key: "output.main", body }] },
			permissionForm: { height: 80, prediction: { feedbackRows: 1 } },
			items: [row],
		};
		let previous = extractDataRevision(data);
		for (const mutate of [
			() => {
				data.status = "success";
			},
			() => {
				data.timeoutMs = 2000;
			},
			() => {
				data.truncatedLeafCount = 0;
			},
			() => {
				body.text = "aaaabbbb_";
			},
			() => {
				body.text = "aaaa\nbbbb";
			},
			() => {
				body.format = "text";
			},
			() => {
				body.range.epoch = "epoch-two";
			},
			() => {
				body.range.startColumn = 2;
			},
			() => {
				data.permissionForm.height = 120;
			},
			() => {
				data.permissionForm.prediction.feedbackRows = 2;
			},
			() => {
				row.identity.toolDetailRef.toolCallId = "call-two";
			},
			() => {
				row.bodyText = "new_ body";
			},
			() => {
				data.items.push({ ...row, key: "row-two" });
			},
		]) {
			mutate();
			const next = extractDataRevision(data);
			expect(next).not.toBe(previous);
			previous = next;
		}
	});

	it("does not admit oversized strings and always keeps their sampling bounded", async () => {
		const { MeasureCache } = await import("./measure-cache");
		const cache = new MeasureCache(10);
		const huge = "z".repeat(2_000_000);
		const sampling = spyOn(String.prototype, "charCodeAt");
		try {
			cache.signatureForText(huge);
			const firstReads = sampling.mock.calls.length;
			cache.signatureForText(huge);
			expect(firstReads).toBe(513); // Original 512 samples plus the final character.
			expect(sampling.mock.calls.length).toBe(firstReads * 2);
			expect(cache.textSignatureEntries).toBe(0);
			expect(cache.retainedTextSignatureChars).toBe(0);
		} finally {
			sampling.mockRestore();
		}
	});

	it("never indexes growing oversized text in the production key and charges exact guards to the budget", async () => {
		const { captureMeasureRevision, MeasureCache } = await import("./measure-cache");
		const data = { text: "x".repeat(1_000_000) };
		const sampling = spyOn(String.prototype, "charCodeAt");
		try {
			for (let i = 0; i < 128; i++) {
				data.text += "x";
				captureMeasureRevision(data);
			}
			expect(sampling.mock.calls.length).toBe(0);
		} finally {
			sampling.mockRestore();
		}
		const cache = new MeasureCache(100, 100);
		cache.set("one", { height: 10 } as never, "family", ["first"]);
		expect(cache.get("one", ["other"])).toBeUndefined();
		expect(cache.get("one", ["first"])?.height).toBe(10);
		cache.set("large", { height: 10 } as never, "family", captureMeasureRevision(data).texts);
		expect(cache.size).toBe(0);
		expect(cache.retainedSourceChars).toBe(0);
	});

	it("admits the maximum short length but bypasses the first oversized key", async () => {
		const { MeasureCache, TEXT_SIGNATURE_MAX_TEXT_CHARS } = await import("./measure-cache");
		const cache = new MeasureCache(10);
		cache.signatureForText("x".repeat(TEXT_SIGNATURE_MAX_TEXT_CHARS));
		cache.signatureForText("x".repeat(TEXT_SIGNATURE_MAX_TEXT_CHARS + 1));
		expect(cache.textSignatureEntries).toBe(1);
		expect(cache.retainedTextSignatureChars).toBe(TEXT_SIGNATURE_MAX_TEXT_CHARS);
	});

	it("bounds entry count without evicting the admitted sequential-scan cohort", async () => {
		const { MeasureCache, TEXT_SIGNATURE_MAX_ENTRIES } = await import("./measure-cache");
		const cache = new MeasureCache(10);
		for (let index = 0; index < TEXT_SIGNATURE_MAX_ENTRIES; index++) {
			cache.signatureForText(`entry-${String(index).padStart(5, "0")}`);
		}
		const chars = cache.retainedTextSignatureChars;
		expect(cache.textSignatureEntries).toBe(TEXT_SIGNATURE_MAX_ENTRIES);
		cache.signatureForText("later-cold-value");
		expect(cache.textSignatureEntries).toBe(TEXT_SIGNATURE_MAX_ENTRIES);
		expect(cache.retainedTextSignatureChars).toBe(chars);
		const sampling = spyOn(String.prototype, "charCodeAt");
		try {
			cache.signatureForText("entry-00000");
			expect(sampling.mock.calls.length).toBe(0);
		} finally {
			sampling.mockRestore();
		}
	});

	it("bounds retained UTF-16 characters independently of the entry ceiling", async () => {
		const { MeasureCache, TEXT_SIGNATURE_MAX_TEXT_CHARS, TEXT_SIGNATURE_CHAR_BUDGET } =
			await import("./measure-cache");
		const cache = new MeasureCache(10);
		const suffix = "文".repeat(TEXT_SIGNATURE_MAX_TEXT_CHARS - 6);
		const count = Math.floor(TEXT_SIGNATURE_CHAR_BUDGET / TEXT_SIGNATURE_MAX_TEXT_CHARS);
		for (let index = 0; index < count; index++) {
			cache.signatureForText(`${String(index).padStart(6, "0")}${suffix}`);
		}
		expect(cache.retainedTextSignatureChars).toBe(TEXT_SIGNATURE_CHAR_BUDGET);
		cache.signatureForText("later");
		expect(cache.retainedTextSignatureChars).toBe(TEXT_SIGNATURE_CHAR_BUDGET);
		expect(cache.textSignatureEntries).toBe(count);
	});

	it("clears signatures with storage, while stats resets leave warm values intact", async () => {
		const { MeasureCache } = await import("./measure-cache");
		const cache = new MeasureCache(1);
		const text = "unchanged";
		cache.signatureForText(text);
		const sampling = spyOn(String.prototype, "charCodeAt");
		try {
			cache.resetStats();
			cache.signatureForText(text);
			expect(sampling.mock.calls.length).toBe(0);
			cache.clear();
			expect(cache.textSignatureEntries).toBe(0);
			expect(cache.retainedTextSignatureChars).toBe(0);
			cache.signatureForText(text);
			expect(sampling.mock.calls.length).toBe(text.length);
			const measured = {
				height: 1,
				blocks: [],
				contentWidth: 1,
				usedWidth: 1,
				frame: null,
			} as never;
			cache.set("first", measured);
			cache.set("second", measured); // Measurement storage reached its own ceiling.
			expect(cache.textSignatureEntries).toBe(0);
			expect(cache.retainedTextSignatureChars).toBe(0);
		} finally {
			sampling.mockRestore();
		}
	});
});

describe("MeasureCache", () => {
	it("returns cached value for identical key", async () => {
		const { MeasureCache } = await import("./measure-cache");
		const cache = new MeasureCache(100);
		const result = {
			height: 42,
			blocks: [],
			frame: null as never,
			contentWidth: 600,
			usedWidth: 600,
		};
		cache.set("k1", result as never);
		expect(cache.get("k1")).toBe(result);
		expect(cache.hits).toBe(1);
	});

	it("returns undefined for missing key", async () => {
		const { MeasureCache } = await import("./measure-cache");
		const cache = new MeasureCache(100);
		expect(cache.get("nope")).toBeUndefined();
		expect(cache.misses).toBe(1);
	});

	it("bulk-clears when ceiling is reached (bounded memory)", async () => {
		const { MeasureCache } = await import("./measure-cache");
		const cache = new MeasureCache(3);
		const mk = (n: number) =>
			({ height: n, blocks: [], frame: null as never, contentWidth: 600, usedWidth: 600 }) as never;
		cache.set("a", mk(1));
		cache.set("b", mk(2));
		cache.set("c", mk(3));
		expect(cache.size).toBe(3);
		// Inserting a 4th entry exceeds ceiling → bulk-clear then insert
		cache.set("d", mk(4));
		expect(cache.size).toBe(1); // only the new entry survives
		expect(cache.get("a")).toBeUndefined();
		expect(cache.get("b")).toBeUndefined();
		expect(cache.get("c")).toBeUndefined();
		expect(cache.get("d")).toBeDefined();
	});

	it("does not clear when updating an existing key at capacity", async () => {
		const { MeasureCache } = await import("./measure-cache");
		const cache = new MeasureCache(3);
		const mk = (n: number) =>
			({ height: n, blocks: [], frame: null as never, contentWidth: 600, usedWidth: 600 }) as never;
		cache.set("a", mk(1));
		cache.set("b", mk(2));
		cache.set("c", mk(3));
		// Overwriting "a" at capacity should NOT trigger bulk-clear
		cache.set("a", mk(10));
		expect(cache.size).toBe(3);
		expect(cache.get("a")).toBeDefined();
		expect((cache.get("a") as { height: number }).height).toBe(10);
	});

	it("clear() empties the cache and resets stats", async () => {
		const { MeasureCache } = await import("./measure-cache");
		const cache = new MeasureCache(100);
		const mk = (n: number) =>
			({ height: n, blocks: [], frame: null as never, contentWidth: 600, usedWidth: 600 }) as never;
		cache.set("x", mk(1));
		cache.get("x");
		cache.clear();
		expect(cache.size).toBe(0);
		expect(cache.hits).toBe(0);
		expect(cache.get("x")).toBeUndefined();
	});
});

describe("buildCacheKey", () => {
	it("produces identical keys for same inputs", async () => {
		const { buildCacheKey } = await import("./measure-cache");
		const k1 = buildCacheKey("msg-123", "markdown", 600, 5, undefined);
		const k2 = buildCacheKey("msg-123", "markdown", 600, 5, undefined);
		expect(k1).toBe(k2);
	});

	it("differentiates by contentWidth", async () => {
		const { buildCacheKey } = await import("./measure-cache");
		const k1 = buildCacheKey("msg-123", "markdown", 600, 5, undefined);
		const k2 = buildCacheKey("msg-123", "markdown", 800, 5, undefined);
		expect(k1).not.toBe(k2);
	});

	it("differentiates by lod", async () => {
		const { buildCacheKey } = await import("./measure-cache");
		const k1 = buildCacheKey("msg-123", "tool-call", 600, 5, undefined);
		const k2 = buildCacheKey("msg-123", "tool-call", 600, 3, undefined);
		expect(k1).not.toBe(k2);
	});

	it("differentiates by opts (expand state)", async () => {
		const { buildCacheKey } = await import("./measure-cache");
		const k1 = buildCacheKey("msg-123", "reasoning", 600, 5, { expanded: true });
		const k2 = buildCacheKey("msg-123", "reasoning", 600, 5, { expanded: false });
		expect(k1).not.toBe(k2);
	});

	it("differentiates by opts with array values (expandedIndices)", async () => {
		const { buildCacheKey } = await import("./measure-cache");
		const k1 = buildCacheKey("msg-123", "activity-trace", 600, 2, { expandedIndices: [1, 3] });
		const k2 = buildCacheKey("msg-123", "activity-trace", 600, 2, { expandedIndices: [1, 3, 5] });
		expect(k1).not.toBe(k2);
	});

	it("produces same key regardless of opts key order", async () => {
		const { buildCacheKey } = await import("./measure-cache");
		const k1 = buildCacheKey("msg-123", "tool-call", 600, 5, {
			expanded: true,
			isActive: false,
		});
		const k2 = buildCacheKey("msg-123", "tool-call", 600, 5, {
			isActive: false,
			expanded: true,
		});
		expect(k1).toBe(k2);
	});

	it("treats empty opts same as undefined opts", async () => {
		const { buildCacheKey } = await import("./measure-cache");
		const k1 = buildCacheKey("msg-123", "markdown", 600, 5, undefined);
		const k2 = buildCacheKey("msg-123", "markdown", 600, 5, {});
		expect(k1).toBe(k2);
	});

	it("rounds contentWidth to integer", async () => {
		const { buildCacheKey } = await import("./measure-cache");
		const k1 = buildCacheKey("msg-123", "markdown", 600.4, 5, undefined);
		const k2 = buildCacheKey("msg-123", "markdown", 600.1, 5, undefined);
		expect(k1).toBe(k2);
	});

	it("differentiates by dataRevision (status transitions)", async () => {
		const { buildCacheKey } = await import("./measure-cache");
		const k1 = buildCacheKey("tool-abc", "tool-call", 600, 5, undefined, "s:running");
		const k2 = buildCacheKey("tool-abc", "tool-call", 600, 5, undefined, "s:success");
		expect(k1).not.toBe(k2);
	});
});

describe("extractDataRevision", () => {
	it("keys auxiliary paint, inspector content and structured navigation targets", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const auxiliary = {
			contentRole: "auxiliary",
			status: "success",
			sourceStatus: "completed",
			toolName: "Agent A",
			summary: "report A",
			target: { kind: "narrator", narratorId: "a" },
		};
		const base = extractDataRevision(auxiliary);
		for (const patch of [
			{ toolName: "Agent B" },
			{ summary: "report B" },
			{ sourceStatus: "failed" },
			{ target: { kind: "narrator", narratorId: "b" } },
		]) {
			expect(extractDataRevision({ ...auxiliary, ...patch })).not.toBe(base);
		}
		const detail = (id: string) => ({
			detail: {
				kind: "sections",
				sections: [
					{
						key: "refs",
						body: {
							kind: "structured",
							entries: [
								{
									title: "Same title",
									target: { kind: "knowledge", entryId: id, scope: "global" },
								},
							],
						},
					},
				],
			},
		});
		expect(extractDataRevision(detail("a"))).not.toBe(extractDataRevision(detail("b")));
	});
	it("extracts status from tool data", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		expect(extractDataRevision({ status: "running", toolName: "Read" })).toBe("s:running");
		expect(extractDataRevision({ status: "success", toolName: "Read" })).toBe("s:success");
	});

	it("includes isStreaming flag", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const rev = extractDataRevision({ status: "running", isStreaming: true });
		expect(rev).toContain("s:running");
		expect(rev).toContain("st:1");
	});

	it("includes isActive and isTerminal flags", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		expect(extractDataRevision({ isActive: true })).toContain("ac:1");
		expect(extractDataRevision({ isTerminal: true })).toContain("te:1");
	});

	it("returns undefined for data without height-affecting mutable fields", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		expect(extractDataRevision(null)).toBeUndefined();
		expect(extractDataRevision("plain string")).not.toBe(extractDataRevision("other string"));
		expect(extractDataRevision({ toolName: "Read" })).toBeUndefined();
	});

	/**
	 * `+N -N` is height-NEUTRAL but PAINTED from the cached payload, which is exactly
	 * the combination CONTRACT.md §4.5 constraint 3 warns about: the cache stores the
	 * whole `MeasuredElement`, including values the renderer merely draws. The counts
	 * can appear or be corrected while `spec.key`, `messageVersion` and every
	 * height-bearing field stay put (a payload fetch resolving a truncated Edit; a
	 * live patch landing the tool's metadata on an already-terminal status), so
	 * without keying them a rebuild would keep painting the previous numbers — which
	 * look every bit as authoritative as correct ones.
	 */
	it("keys a card's `+N -N` counts, so a corrected figure cannot hit the old entry", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const card = (diffStats: unknown) => ({ status: "success", diffStats });

		// Appearing at all must move the key: same status, previously no figure.
		const none = extractDataRevision(card(undefined));
		const some = extractDataRevision(card({ added: 12, removed: 3 }));
		expect(some).not.toBe(none);
		expect(some).toContain("df:12/3");

		// A CORRECTED figure must move it too — presence alone is not enough.
		expect(extractDataRevision(card({ added: 40, removed: 3 }))).not.toBe(some);
		expect(extractDataRevision(card({ added: 12, removed: 9 }))).not.toBe(some);

		// A real zero is distinguishable from absent, matching the data contract.
		expect(extractDataRevision(card({ added: 0, removed: 0 }))).toContain("df:0/0");

		// A malformed pair contributes nothing rather than a partial key.
		expect(extractDataRevision(card({ added: "12" }))).toBe(none);
		expect(extractDataRevision(card(null))).toBe(none);
	});

	/**
	 * A system card's OWN body text is height-affecting: `system-text` paints
	 * `data.text` as pre-wrap, so the height is a function of how it wraps.
	 * `detailTextRevision` only reaches `data.detail`, which a system card has none
	 * of, so this used to be the one text field with no coverage at all.
	 *
	 * It matters because of the compact-marker live-patch channel
	 * (PretextExactMessageList's `replaceOrReload`), which swaps the whole message
	 * in place while deliberately holding `messageVersion` fixed — leaving `status`
	 * as the only thing that could move the key.
	 */
	it("signs a system card's own text, so a same-status rewrite cannot hit the old height", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const marker = (text: string, status = "compacted") => ({ status, text });

		// The failure mode: SAME status, different prose. A `compacted` marker whose
		// summary was rewritten used to produce a byte-identical revision.
		const first = extractDataRevision(marker("Compressed 12 messages"));
		const rewritten = extractDataRevision(marker("Compressed 12 messages into a summary"));
		expect(first).not.toBe(rewritten);

		// Two `failed` markers with different error text — same shape, same status.
		const failedA = extractDataRevision(marker("stream ended unexpectedly", "failed"));
		const failedB = extractDataRevision(marker("provider returned 429", "failed"));
		expect(failedA).not.toBe(failedB);

		// Same-length rewrites too: length alone is not a content signature, and the
		// pre-wrap height depends on where the line breaks fall.
		const oneLine = extractDataRevision(marker("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"));
		const sixLines = extractDataRevision(marker("aaaa\naaaa\naaaa\naaaa\naaaa\naaaaa"));
		expect(oneLine).not.toBe(sixLines);

		// And identical input must still be identical, or the card never caches.
		expect(extractDataRevision(marker("Compressed 12 messages"))).toBe(first);
	});

	it("tracks a capped detail's body length (its text now drives the height)", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const withDetail = (text?: string) => ({
			status: "pending",
			detail: {
				kind: "sections",
				sections: [
					{
						key: "output.main",
						body: { kind: "capped", cap: "plan", ...(text === undefined ? {} : { text }) },
					},
				],
			},
		});
		// A plan arriving from a pending permission must not reuse the empty height.
		const empty = extractDataRevision(withDetail());
		const filled = extractDataRevision(withDetail("# Plan\n\nbody"));
		expect(filled).not.toBe(empty);
		// An edit that changes the length invalidates too.
		expect(extractDataRevision(withDetail("# Plan\n\nbody edited"))).not.toBe(filled);
		// The signature leads with the exact length, then a sampled content hash.
		expect(filled).toContain("tx:12.");
	});

	// Length alone let two same-length bodies share a key. The pending-permission
	// plan injection rebuilds from the same loaded input, so `documentRevision`
	// does not move and the stale height (measured 104px vs 164px at one width)
	// was served for the new body.
	it("distinguishes SAME-LENGTH bodies with different line structure", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const body = (text: string) => ({
			status: "success",
			detail: {
				kind: "sections",
				sections: [{ key: "output.main", body: { kind: "capped", cap: "term", text } }],
			},
		});
		const oneLine = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"; // 30 chars, 1 line
		const sixLines = "aaaa\naaaa\naaaa\naaaa\naaaa\naaaaa"; // 30 chars, 6 lines
		expect(oneLine.length).toBe(sixLines.length);
		expect(extractDataRevision(body(oneLine))).not.toBe(extractDataRevision(body(sixLines)));
		// Identical text must still produce an identical revision, or nothing caches.
		expect(extractDataRevision(body(oneLine))).toBe(extractDataRevision(body(oneLine)));
	});

	// Sampling is strided rather than prefix-bounded so it covers the entire range
	// the measure layer can parse (DETAIL_MARKDOWN_PREFIX_MAX_CHARS = 32KB).
	it("detects a same-length edit anywhere inside the measured range", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const rev = (text: string) =>
			extractDataRevision({
				detail: { kind: "sections", sections: [{ key: "output.main", body: { text } }] },
			});
		for (const depth of [500, 2_000, 8_000, 30_000]) {
			const base = "x".repeat(depth);
			expect(rev(`${base}aaaa bbbb`)).not.toBe(rev(`${base}aaaabbbb_`));
		}
		// A change confined to the very last character is still caught.
		const long = "q".repeat(100_000);
		expect(rev(`${long}A`)).not.toBe(rev(`${long}B`));
	});

	it("keeps the revision cost bounded for a megabyte body", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const huge = "z".repeat(2_000_000);
		const started = performance.now();
		extractDataRevision({
			detail: { kind: "sections", sections: [{ key: "output.main", body: { text: huge } }] },
		});
		// Fixed sample count → far below any per-frame budget (~0.05ms in practice).
		expect(performance.now() - started).toBeLessThan(20);
	});

	it("tracks body text nested inside a MULTI-PART detail's sections", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const sectioned = (text: string) => ({
			status: "success",
			detail: {
				kind: "sections",
				sections: [
					{ body: { kind: "meta-rows", rows: [{ text: "/src/a.ts" }] } },
					{ label: "output", body: { kind: "capped", cap: "code", text } },
				],
			},
		});
		// The async detail fetch replaces a truncated preview with the full body.
		// Reading only the TOP-LEVEL text fields would return the same revision for
		// both, so the card would hit the stale entry and keep its preview height.
		const preview = extractDataRevision(sectioned("first 200 chars…"));
		const full = extractDataRevision(sectioned("x".repeat(20_000)));
		expect(preview).not.toBe(full);
		expect(full).toContain("tx:20000.");
	});

	it("distinguishes a changed section label / section count", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const base = {
			status: "success",
			detail: {
				kind: "sections",
				sections: [{ label: "output", body: { kind: "capped", cap: "code", text: "a" } }],
			},
		};
		const relabelled = {
			status: "success",
			detail: {
				kind: "sections",
				sections: [{ label: "result", body: { kind: "capped", cap: "code", text: "a" } }],
			},
		};
		const extra = {
			status: "success",
			detail: {
				kind: "sections",
				sections: [
					{ label: "output", body: { kind: "capped", cap: "code", text: "a" } },
					{ label: "error", body: { kind: "error", text: "boom" } },
				],
			},
		};
		expect(extractDataRevision(base)).not.toBe(extractDataRevision(relabelled));
		expect(extractDataRevision(base)).not.toBe(extractDataRevision(extra));
	});

	it("tracks structured ENTRIES and meta ROWS growing", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const withEntries = (count: number) => ({
			status: "success",
			detail: {
				kind: "sections",
				sections: [
					{
						key: "output.main",
						body: {
							kind: "structured",
							bodyLines: [],
							entries: Array.from({ length: count }, (_, i) => ({ title: `e${i}`, snippet: "s" })),
						},
					},
				],
			},
		});
		expect(extractDataRevision(withEntries(1))).not.toBe(extractDataRevision(withEntries(2)));

		const withRows = (text: string) => ({
			status: "success",
			detail: {
				kind: "sections",
				sections: [{ key: "output.main", body: { kind: "meta-rows", rows: [{ text }] } }],
			},
		});
		expect(extractDataRevision(withRows("short"))).not.toBe(
			extractDataRevision(withRows("a much longer path value")),
		);
	});

	it("invalidates question line breaks and action rows for standalone, grouped and drilled-in forms", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const variants = [
			{},
			{ questionReflect: true },
			{ questionDefer: true },
			{ questionPlaceholder: "Write a longer answer" },
			{ hasCountdown: true },
			{ questions: [{ header: "Pick", description: "Longer", options: [] }] },
			{ questions: [{ header: "Pick", multiSelect: true, options: [] }] },
			{ questions: [{ header: "Pick", options: [{ header: "A", description: "Preview" }] }] },
		];
		for (const wrap of [
			(card: unknown) => card,
			(card: unknown) => ({ toolCalls: [card] }),
			(card: unknown) => ({ items: [{ key: "q", card }] }),
		]) {
			const keys = variants.map((overrides) =>
				extractDataRevision(
					wrap({
						toolName: "AskUserQuestion",
						permissionForm: {
							prediction: { questions: [{ header: "Pick", options: [] }], ...overrides },
						},
					}),
				),
			);
			expect(new Set(keys).size).toBe(variants.length);
		}
	});
	it("tracks an ask replay gaining its answer", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		// The card keeps its spec.key while the question is answered, so without a
		// questions branch the answered card would serve the unanswered height and
		// clip the answer row away.
		const askDetail = (question: Record<string, unknown>) => ({
			status: "success",
			detail: {
				kind: "sections",
				sections: [{ key: "output.main", body: { kind: "ask", questions: [question] } }],
			},
		});
		const unanswered = askDetail({
			header: "Pick",
			omitHeader: true,
			options: [{ header: "Alpha" }, { header: "Beta" }],
		});
		const answered = askDetail({
			header: "Pick",
			omitHeader: true,
			options: [{ header: "Alpha", selected: true }, { header: "Beta" }],
			answer: "Answer: Alpha",
		});
		expect(extractDataRevision(unanswered)).not.toBe(extractDataRevision(answered));
		// The background sizes the live form's frame, and can stream in after the questions.
		const [section] = unanswered.detail.sections;
		const withContext = {
			...unanswered,
			detail: {
				kind: "sections",
				sections: [{ ...section, body: { ...section.body, context: "Why it matters" } }],
			},
		};
		expect(extractDataRevision(withContext)).not.toBe(extractDataRevision(unanswered));

		// Option / question count and description text all move the revision.
		const oneOption = askDetail({ header: "Pick", options: [{ header: "Alpha" }] });
		expect(extractDataRevision(oneOption)).not.toBe(extractDataRevision(unanswered));
		const described = askDetail({
			header: "Pick",
			options: [{ header: "Alpha", description: "a much longer description line" }],
		});
		expect(extractDataRevision(described)).not.toBe(extractDataRevision(oneOption));
		// omitHeader changes the height (one row less) and must be part of the key.
		expect(extractDataRevision(oneOption)).not.toBe(
			extractDataRevision(
				askDetail({ header: "Pick", omitHeader: true, options: [{ header: "Alpha" }] }),
			),
		);
	});

	// A STANDALONE card's truncated → full payload swap. The drilled-in trace row
	// keyed this all along (`tdn:`); the standalone card did not, and that is the
	// "loading full data…" that never resolved: a capped box only measures a
	// bounded PREFIX, so an 8KB preview and the 40KB full text can slice to the
	// same measured text — the detail signature does not move, `status` is already
	// terminal, and nothing else in the key changes either. The rebuild after the
	// fetch then hit the pre-fetch entry, whose payload still said
	// `truncatedLeafCount > 0`, so the notice kept painting its loading state.
	it("re-keys a standalone card when its truncated payload is replaced", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const card = (over: Record<string, unknown> = {}) => ({
			status: "success",
			detail: {
				kind: "sections",
				sections: [
					{
						key: "output.main",
						body: { kind: "capped", cap: "term", text: "identical measured prefix" },
					},
				],
			},
			...over,
		});
		const truncated = extractDataRevision(
			card({ truncatedLeafCount: 1, truncatedTotalBytes: 3072 }),
		);
		// Post-fetch the adapter omits the fields entirely (see truncatedPayloadFields).
		const resolved = extractDataRevision(card());
		expect(truncated).not.toBe(resolved);
		expect(truncated).toContain("tp:1");
		// Several cut fields is a distinct height from one (the notice reports both),
		// and an unchanged card must still HIT or nothing would ever cache.
		expect(extractDataRevision(card({ truncatedLeafCount: 2 }))).not.toBe(truncated);
		expect(extractDataRevision(card({ truncatedLeafCount: 1 }))).toBe(
			extractDataRevision(card({ truncatedLeafCount: 1 })),
		);
	});

	it("tracks generic input/output body lengths", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const rev = extractDataRevision({
			status: "success",
			detail: {
				kind: "sections",
				sections: [
					{
						key: "input.arguments",
						body: { ...bodyFixture("output.main", "abc"), source: "input.arguments" },
					},
					{ key: "output.main", body: bodyFixture("output.main", "de") },
				],
			},
		});
		expect(rev).toContain("tx:3");
		expect(rev).toContain("tx:2");
	});

	/**
	 * A DRILLED-IN trace row nests a whole tool card, so the fold's height now
	 * depends on that card. `opts.expandedIndices` says WHICH rows are open, never
	 * what is inside them, so the one transition it cannot express is the important
	 * one: loading the full payload swaps a truncated body (which reserved the whole
	 * cap) for the exact text and shrinks the card, while spec.key, messageVersion
	 * and opts all stay put.
	 */
	describe("drilled-in trace rows", () => {
		const traceWith = (card?: Record<string, unknown>) => ({
			headerCount: "1 call",
			items: [{ key: "tool-tu-1", title: "Read · a.ts", ...(card ? { card } : {}) }],
		});
		const codeCard = (over: Record<string, unknown> = {}) => ({
			toolName: "Read",
			status: "success",
			detail: {
				kind: "sections",
				sections: [
					{ key: "output.main", body: { kind: "capped", cap: "code", text: "line1\nline2" } },
				],
			},
			...over,
		});

		/**
		 * The per-ROW counterpart of the card-level `df:` key above. A folded row paints
		 * its own `+N -N`, and a fold's key is minted from its FIRST member — so a row
		 * gaining or correcting its counts moves nothing else in the key.
		 */
		it("keys each row's `+N -N` counts", async () => {
			const { extractDataRevision } = await import("./measure-cache");
			const rowWith = (diffStats?: unknown) => ({
				headerCount: "1 call",
				items: [{ key: "tool-tu-1", title: "Edit · a.ts", diffStats }],
			});
			const none = extractDataRevision(rowWith());
			const some = extractDataRevision(rowWith({ added: 12, removed: 3 }));
			expect(some).not.toBe(none);
			expect(some).toContain("df:12/3");
			// A corrected count re-keys as well.
			expect(extractDataRevision(rowWith({ added: 40, removed: 3 }))).not.toBe(some);
		});

		/**
		 * The per-row PAINTED duration, which is not always `timing.durationMs`.
		 *
		 * It derives from `_metadata.execDurationMs`, and a live patch can land that
		 * metadata ALONE on a call whose status is already terminal — the same window
		 * `diffStats` above needs its own key component for. Without this the rebuild
		 * serves the pre-patch row and keeps painting the figure that includes the gate
		 * wait, which is worse than painting none: a duration reads as authoritative.
		 */
		it("keys each row's painted duration independently of the full span", async () => {
			const { extractDataRevision } = await import("./measure-cache");
			const rowWith = (displayDurationMs?: number) => ({
				headerCount: "1 call",
				items: [
					{
						key: "tool-tu-1",
						title: "Bash · git diff",
						status: "success",
						// Held FIXED across the cases, which is the point: only the painted
						// figure moves, so nothing else in the key can cover for it.
						timing: { createdAt: 0, durationMs: 20_000 },
						...(displayDurationMs != null ? { displayDurationMs } : {}),
					},
				],
			});
			const none = extractDataRevision(rowWith());
			const exec = extractDataRevision(rowWith(1_200));
			expect(exec).not.toBe(none);
			expect(exec).toContain("tmd:1200");
			// A corrected figure re-keys too.
			expect(extractDataRevision(rowWith(1_500))).not.toBe(exec);
		});

		it("keys terminal timing corrections on cards and rows even with unchanged displayed duration", async () => {
			const { extractDataRevision } = await import("./measure-cache");
			const base = {
				status: "success",
				durationMs: 1000,
				executionStartedAt: 0,
				completedAt: 1000,
			};
			const changed = {
				...base,
				fileChangeTiming: { waitMs: 200, executionMs: 800, totalMs: 1000 },
			};
			expect(extractDataRevision(changed)).not.toBe(extractDataRevision(base));
			expect(extractDataRevision({ ...changed, completedAt: 1100 })).not.toBe(
				extractDataRevision(changed),
			);
			const trace = (timing: unknown) => ({
				items: [{ key: "tool-tu-1", timing, displayDurationMs: 800 }],
			});
			expect(extractDataRevision(trace(changed))).not.toBe(extractDataRevision(trace(base)));
			expect(
				extractDataRevision(
					trace({ ...changed, fileChangeTiming: { waitMs: 300, executionMs: 800, totalMs: 1100 } }),
				),
			).not.toBe(extractDataRevision(trace(changed)));
		});

		it("a collapsed fold pays nothing (no card → no card component)", async () => {
			const { extractDataRevision } = await import("./measure-cache");
			const rev = extractDataRevision(traceWith());
			expect(rev).toContain("tk:tool-tu-1");
			expect(rev).not.toContain("tds:");
			expect(rev).not.toContain("tdn:");
		});

		it("opening a row changes the revision", async () => {
			const { extractDataRevision } = await import("./measure-cache");
			expect(extractDataRevision(traceWith(codeCard()))).not.toBe(extractDataRevision(traceWith()));
		});

		it("the truncated → full payload swap re-keys the fold", async () => {
			const { extractDataRevision } = await import("./measure-cache");
			// Before: a prefix that reserved the whole cap. After: the exact body.
			const preview = extractDataRevision(
				traceWith(
					codeCard({
						truncatedLeafCount: 1,
						detail: {
							kind: "sections",
							sections: [
								{
									key: "output.main",
									body: { kind: "capped", cap: "code", text: "first 200…", textTruncated: true },
								},
							],
						},
					}),
				),
			);
			const full = extractDataRevision(
				traceWith(
					codeCard({
						detail: {
							kind: "sections",
							sections: [
								{
									key: "output.main",
									body: { kind: "capped", cap: "code", text: "x".repeat(20_000) },
								},
							],
						},
					}),
				),
			);
			expect(full).not.toBe(preview);
			expect(preview).toContain("tdn:1");
		});

		it("a status transition on the drilled-in card re-keys the fold", async () => {
			const { extractDataRevision } = await import("./measure-cache");
			expect(extractDataRevision(traceWith(codeCard({ status: "fail" })))).not.toBe(
				extractDataRevision(traceWith(codeCard())),
			);
		});

		it("a reflection gate appearing inside the card re-keys the fold", async () => {
			const { extractDataRevision } = await import("./measure-cache");
			expect(
				extractDataRevision(
					traceWith(codeCard({ reflection: { title: "Danger", status: "running" } })),
				),
			).not.toBe(extractDataRevision(traceWith(codeCard())));
		});

		it("an unchanged drilled-in row still HITS (or nothing would ever cache)", async () => {
			const { extractDataRevision } = await import("./measure-cache");
			expect(extractDataRevision(traceWith(codeCard()))).toBe(
				extractDataRevision(traceWith(codeCard())),
			);
		});

		// A drilled card must repaint activity, session identity and disclosures even
		// when the owning trace has the same key, message version and fold options.
		const agentCard = (over: Record<string, unknown> = {}) => ({
			agentType: "explore",
			description: "trace the vlist path",
			status: "success",
			recentCallCount: 0,
			recentCallNames: [],
			...over,
		});

		it("a subagent card's recent calls arriving re-keys the fold", async () => {
			const { extractDataRevision } = await import("./measure-cache");
			const before = extractDataRevision(traceWith(agentCard()));
			const after = extractDataRevision(
				traceWith(agentCard({ recentCallCount: 2, recentCallNames: ["Read", "Grep"] })),
			);
			expect(after).not.toBe(before);
			expect(after).toContain("gn:2");
		});

		it("re-keys both card forms for changed child identity or explicit detail choices", async () => {
			const { extractDataRevision } = await import("./measure-cache");
			const versions = [
				{ sessionId: "a" },
				{ sessionId: "b" },
				{ sessionId: "a", isAgentUpdate: true },
				{ sessionId: "a", resultOpen: true },
				{ sessionId: "a", fileChangesExpanded: true },
			].map(agentCard);
			expect(new Set(versions.map((card) => extractDataRevision(card))).size).toBe(versions.length);
			expect(new Set(versions.map((card) => extractDataRevision(traceWith(card)))).size).toBe(
				versions.length,
			);
		});
		it("a launch receipt re-keys a folded historical Agent card even at the same tool status", async () => {
			const { extractDataRevision } = await import("./measure-cache");
			expect(extractDataRevision(traceWith(agentCard({ launchStatus: "started" })))).not.toBe(
				extractDataRevision(traceWith(agentCard())),
			);
		});

		it("a subagent conclusion landing re-keys the fold (status stays success)", async () => {
			const { extractDataRevision } = await import("./measure-cache");
			expect(
				extractDataRevision(
					traceWith(
						agentCard({ resultBody: bodyFixture("output.main", "found the dispatch site") }),
					),
				),
			).not.toBe(extractDataRevision(traceWith(agentCard())));
		});

		it("opening the prompt inside a drilled-in subagent card re-keys the fold", async () => {
			const { extractDataRevision } = await import("./measure-cache");
			// The prompt fold lives on the CARD, not in the trace's opts, so it is the
			// only thing that moves when the reader unfolds it.
			expect(
				extractDataRevision(
					traceWith(
						agentCard({ promptBody: bodyFixture("input.prompt", "look"), promptOpen: true }),
					),
				),
			).not.toBe(
				extractDataRevision(
					traceWith(agentCard({ promptBody: bodyFixture("input.prompt", "look") })),
				),
			);
		});

		it("an ordinary tool card pays nothing for the subagent component", async () => {
			const { extractDataRevision } = await import("./measure-cache");
			// Gated on `agentType`, which only SubagentCardData has.
			expect(extractDataRevision(traceWith(codeCard()))).not.toContain("|ga:");
		});
	});

	/**
	 * The OTHER reveal channel: a reasoning-step row inside the L1/L2 activity fold
	 * expands its markdown body (a tool row nests a card instead). Its height is that
	 * body's, and the body arrives on the row payload rather than in `opts` — so a
	 * body edit with the same open row must not serve the earlier geometry.
	 */
	describe("reasoning rows inside the activity fold", () => {
		const traceWithBody = (bodyText?: string) => ({
			headerCount: "1 reasoning · 0 tools",
			items: [
				{ key: "r-run0-0-step-0", title: "Check the cache", ...(bodyText ? { bodyText } : {}) },
			],
		});

		it("a row that gained a body re-keys the fold", async () => {
			const { extractDataRevision } = await import("./measure-cache");
			expect(extractDataRevision(traceWithBody("the key folds lod in"))).not.toBe(
				extractDataRevision(traceWithBody()),
			);
		});

		it("editing the body text re-keys the fold", async () => {
			const { extractDataRevision } = await import("./measure-cache");
			expect(extractDataRevision(traceWithBody("one line"))).not.toBe(
				extractDataRevision(traceWithBody("one line\n\nand a second paragraph")),
			);
		});

		it("an unchanged body still HITS", async () => {
			const { extractDataRevision } = await import("./measure-cache");
			expect(extractDataRevision(traceWithBody("one line"))).toBe(
				extractDataRevision(traceWithBody("one line")),
			);
		});
	});
});

describe("subagent file-change cache identity", () => {
	const file = {
		subagentNarratorId: "child",
		deviceId: "device-a",
		workspacePath: "/repo",
		filePath: "same.ts",
		linesAdded: 2,
		linesRemoved: 1,
		editCount: 1,
		unmeasuredCount: 0,
		outsideParentWorkspace: false,
	};
	const changes = {
		files: [file],
		totalFiles: 1,
		totalUnmeasured: 0,
		bashTouchedCount: 0,
		countsTruncated: false,
		attributionScope: "legacy_unscoped",
	};
	const data = (over: Record<string, unknown> = {}) => ({
		agentType: "general",
		isTerminal: true,
		description: "same card",
		fileChanges: { ...changes, ...over },
	});

	it.each([
		{ deviceId: "device-b" },
		{ workspacePath: "/other" },
		{ subagentNarratorId: "other-child" },
		{ outsideParentWorkspace: true },
		{ outsideParentWorkspace: null },
		{ deviceId: null, workspacePath: null, outsideParentWorkspace: null },
		{ unmeasuredCount: 1 },
	])("invalidates standalone and drilled-in cards for %j", async (over) => {
		const { extractDataRevision, buildCacheKey } = await import("./measure-cache");
		const key = (card: unknown) =>
			buildCacheKey("tool-same", "subagent-card", 600, 5, undefined, extractDataRevision(card));
		const updated = data({ files: [{ ...file, ...over }] });
		expect(key(updated)).not.toBe(key(data()));
		const trace = (card: unknown) => ({ items: [{ key: "same", title: "Agent", card }] });
		expect(key(trace(updated))).not.toBe(key(trace(data())));
	});

	it("tracks every scope component without upgrading legacy windows", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const scope = { sourceToolUseId: "call-a", startedAt: "start", completedAt: "end" };
		const scoped = data({ scope });
		const baseline = extractDataRevision(scoped);
		expect(baseline).not.toBe(extractDataRevision(data()));
		expect(baseline).toContain("legacy_unscoped");
		for (const over of [
			{ sourceToolUseId: "call-b" },
			{ startedAt: "new-start" },
			{ completedAt: "new-end" },
			{ startedAt: null, completedAt: null },
		]) {
			expect(extractDataRevision(data({ scope: { ...scope, ...over } }))).not.toBe(baseline);
		}
		expect(extractDataRevision(data({ attributionScope: "future-scope" }))).not.toBe(
			extractDataRevision(data()),
		);
	});

	it("distinguishes unknown/inside/outside but normalizes missing legacy location to unknown", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const rev = (outsideParentWorkspace: unknown) =>
			extractDataRevision(data({ files: [{ ...file, outsideParentWorkspace }] }));
		expect(new Set([rev(null), rev(false), rev(true)]).size).toBe(3);
		expect(rev(undefined)).toBe(rev(null));
	});

	it("keeps delimiter-bearing identities distinct and rekeys a same-path device swap", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const rows = [file, { ...file, deviceId: "device-b" }];
		expect(extractDataRevision(data({ files: rows }))).not.toBe(
			extractDataRevision(data({ files: [...rows].reverse() })),
		);
		const rev = (deviceId: string, workspacePath: string) =>
			extractDataRevision(data({ files: [{ ...file, deviceId, workspacePath }] }));
		expect(rev("device|/repo", "/other")).not.toBe(rev("device", "/repo|/other"));
	});

	it("actually misses the measure cache when only device or scope changes", async () => {
		const { measureElementCached } = await import("./registry");
		const { measureCache } = await import("./measure-cache");
		measureCache.clear();
		try {
			const measure = (card: unknown) =>
				measureElementCached("subagent-card", card, 600, 5, undefined, "same-tool", 7);
			const baseline = measure(data());
			expect(measure(data())).toBe(baseline);
			const newDevice = measure(data({ files: [{ ...file, deviceId: "device-b" }] }));
			expect(newDevice).not.toBe(baseline);
			expect(newDevice.height).toBe(baseline.height);
			const scope = { sourceToolUseId: "same-tool", startedAt: null, completedAt: null };
			const scoped = measure(data({ scope }));
			expect(scoped).not.toBe(baseline);
			// The window lives in hover text: a new identity, but no extra row.
			expect(scoped.height).toBe(baseline.height);
			const updatedScope = measure(data({ scope: { ...scope, completedAt: "end" } }));
			expect(updatedScope).not.toBe(scoped);
			expect(updatedScope.height).toBe(scoped.height);
			expect(measureCache.hits).toBe(1);
			expect(measureCache.misses).toBe(4);
		} finally {
			measureCache.clear();
		}
	});

	it("rekeys summary-only updates even with no listed files", async () => {
		const { extractDataRevision } = await import("./measure-cache");
		const empty = data({ files: [], totalFiles: 0 });
		const revisions = [
			empty,
			data({ files: [], totalFiles: 0, bashTouchedCount: 3 }),
			data({ files: [], totalFiles: 0, countsTruncated: true }),
		].map(extractDataRevision);
		expect(new Set(revisions).size).toBe(3);
	});
});

describe("isStreamingKey", () => {
	it("detects streaming keys", async () => {
		const { isStreamingKey } = await import("./measure-cache");
		expect(isStreamingKey("__streaming__-bubble")).toBe(true);
		expect(isStreamingKey("msg-abc-__streaming__")).toBe(true);
		expect(isStreamingKey("msg-abc123")).toBe(false);
	});
});

describe("measureElementCached (integration)", () => {
	beforeEach(async () => {
		const { measureCache } = await import("./measure-cache");
		measureCache.clear();
	});

	it.each([1024, 4096])(
		"rejects same-length sampled collisions in a %i-unit mutable system row",
		async (size) => {
			const { measureCache } = await import("./measure-cache");
			const { measureElement, measureElementCached } = await import("./registry");
			const data = { kind: "info", text: "x".repeat(size) };
			// The previous 512 samples all land on even offsets; keep the tail identical too.
			const changed = "x\n".repeat(size / 2 - 1) + "xx";
			expect(measureCache.signatureForText(changed)).toBe(measureCache.signatureForText(data.text));
			const run = () => measureElementCached("system-text", data, 640, 5, undefined, "same", 1);
			const old = run();
			data.text = changed;
			const fresh = measureElement("system-text", data, 640, 5);
			const next = run();
			expect(next.height).toBeGreaterThan(old.height);
			expect(next).toEqual(fresh);
			expect(run()).toBe(next);
			expect(measureCache.misses).toBe(2);
			expect(measureCache.hits).toBe(1);
			expect(measureCache.size).toBe(1);
		},
	);

	it("checks raw markdown and nested detail source, even with unchanged revision and height", async () => {
		const { measureElement, measureElementCached } = await import("./registry");
		const first = "x".repeat(4096);
		const second = "x\n\nxxxxx".repeat(512);
		const markdown = (text: string) =>
			measureElementCached("markdown", text, 640, 5, undefined, "md", 7);
		const old = markdown(first);
		const next = markdown(second);
		expect(next.height).not.toBe(old.height);
		expect(next.height).toBe(measureElement("markdown", second, 640, 5).height);
		const body = bodyFixture("input.prompt", first);
		const data = {
			toolName: "Read",
			category: "read",
			status: "success",
			summary: "fixture",
			detail: { kind: "sections", sections: [{ key: "input.prompt", body }] },
		};
		const run = () => measureElementCached("tool-call", data, 640, 5, { opened: true }, "tool", 7);
		const capped = run();
		body.text = second;
		const updated = run();
		expect(updated.height).toBe(capped.height);
		expect(updated).not.toBe(capped);
		expect(run()).toBe(updated);
	});

	it("rechecks wrapped structured lines, task text and grouped tool bodies", async () => {
		const { measureElement, measureElementCached } = await import("./registry");
		const plain = "x".repeat(1024);
		const changed = "x\n".repeat(511) + "xx";
		const bodies = [
			(text: string) => ({ kind: "structured", bodyLines: [text] }),
			(text: string) => ({
				kind: "structured",
				bodyLines: [],
				entries: [{ title: "entry", meta: text }],
			}),
			(text: string) => ({ kind: "spec-tasks", tasks: [{ text }] }),
		];
		for (const [i, body] of bodies.entries()) {
			const data = (text: string) => ({
				toolCalls: [
					{
						toolName: "Read",
						category: "read",
						status: "success",
						summary: "fixture",
						detail: { kind: "sections", sections: [{ key: "output.main", body: body(text) }] },
					},
				],
			});
			const opts = { expanded: true };
			const run = (text: string) =>
				measureElementCached("tool-call-group", data(text), 640, 5, opts, `group-${i}`, 1);
			const old = run(plain);
			const current = run(changed);
			expect(current).not.toBe(old);
			expect(current.height).toBe(
				measureElement("tool-call-group", data(changed), 640, 5, opts).height,
			);
			expect(run(changed)).toBe(current);
		}
	});

	it("keeps a single warm plan measurement across viewport bucket changes", async () => {
		const { measureElement, measureElementCached } = await import("./registry");
		const { bucketViewportHeight } = await import("./vlist-width-settle");
		const body = { ...bodyFixture("output.main", "# plan"), cap: "plan", textTruncated: true };
		const data = {
			toolName: "ExitPlanMode",
			category: "plan",
			status: "success",
			summary: "fixture",
			detail: { kind: "sections", sections: [{ key: "output.main", body }] },
		};
		const first = measureElementCached("tool-call", data, 640, 5, { opened: true }, "plan", 1);
		for (const height of [749, 750, 749, 1000]) {
			const opts = { opened: true, viewportHeight: bucketViewportHeight(height) };
			expect(measureElementCached("tool-call", data, 640, 5, opts, "plan", 1)).toBe(first);
			expect(measureElement("tool-call", data, 640, 5, opts).height).toBe(first.height);
		}
	});

	it("same inputs produce identical height on second call (cache hit)", async () => {
		const { measureElementCached } = await import("./registry");
		const { measureCache } = await import("./measure-cache");

		const r1 = measureElementCached("markdown", "Hello world.", 600, 5, undefined, "msg-1");
		const r2 = measureElementCached("markdown", "Hello world.", 600, 5, undefined, "msg-1");
		expect(r2.height).toBe(r1.height);
		expect(r2).toBe(r1); // same reference — cache hit
		expect(measureCache.hits).toBe(1);
	});

	it("same inputs at the same documentRevision still hit the cache", async () => {
		const { measureElementCached } = await import("./registry");
		const { measureCache } = await import("./measure-cache");

		const r1 = measureElementCached("markdown", "Hello world.", 600, 5, undefined, "msg-1", 7);
		const r2 = measureElementCached("markdown", "Hello world.", 600, 5, undefined, "msg-1", 7);
		expect(r2).toBe(r1); // upward pagination rebuilds at the same version → reuse
		expect(measureCache.hits).toBe(1);
	});

	it("a new documentRevision invalidates the cache for the same key", async () => {
		const { measureElementCached } = await import("./registry");
		const { measureCache } = await import("./measure-cache");

		const v7 = measureElementCached("markdown", "Hello world.", 600, 5, undefined, "msg-1", 7);
		const v8 = measureElementCached("markdown", "Hello world.", 600, 5, undefined, "msg-1", 8);
		expect(v8).not.toBe(v7); // version bump → miss
		expect(measureCache.hits).toBe(0);
		expect(measureCache.misses).toBe(2);
	});

	it("edited-in-place message: same specKey + new documentRevision reflects new height", async () => {
		const { measureElementCached } = await import("./registry");

		// Assistant markdown block under a stable, non-shared message id.
		const short = measureElementCached("markdown", "short", 600, 5, undefined, "edit-target-b0", 3);
		// The user edits the SAME message to a much longer body. Editing keeps the
		// message id (copy-on-write only forks shared rows) but bumps the version.
		const longText = Array.from(
			{ length: 40 },
			(_, i) => `line ${i} with enough content to force real wrapping across the width`,
		).join("\n\n");
		const edited = measureElementCached(
			"markdown",
			longText,
			600,
			5,
			undefined,
			"edit-target-b0",
			4,
		);
		// Without the version in the key this returned the stale short height.
		expect(edited.height).toBeGreaterThan(short.height);
		// Ground truth: a fresh measure of the long text under a different key.
		const fresh = measureElementCached("markdown", longText, 600, 5, undefined, "fresh-key", 4);
		expect(edited.height).toBe(fresh.height);
	});

	it("different contentWidth invalidates cache", async () => {
		const { measureElementCached } = await import("./registry");
		const { measureCache } = await import("./measure-cache");

		const r1 = measureElementCached(
			"markdown",
			"A long text for wrapping",
			600,
			5,
			undefined,
			"m2",
		);
		const r2 = measureElementCached(
			"markdown",
			"A long text for wrapping",
			200,
			5,
			undefined,
			"m2",
		);
		expect(r2).not.toBe(r1);
		expect(measureCache.hits).toBe(0);
		expect(measureCache.misses).toBe(2);
	});

	it("different lod invalidates cache", async () => {
		const { measureElementCached } = await import("./registry");
		const { measureCache } = await import("./measure-cache");

		const r1 = measureElementCached(
			"reasoning",
			{ text: "thought", isStreaming: false },
			600,
			5,
			{ expanded: false },
			"r1",
		);
		const r2 = measureElementCached(
			"reasoning",
			{ text: "thought", isStreaming: false },
			600,
			3,
			{ expanded: false },
			"r1",
		);
		expect(r2).not.toBe(r1);
		expect(measureCache.hits).toBe(0);
	});

	it("different opts (expand state) invalidates cache", async () => {
		const { measureElementCached } = await import("./registry");
		const { measureCache } = await import("./measure-cache");

		const r1 = measureElementCached(
			"reasoning",
			{ text: "a".repeat(400), isStreaming: false },
			600,
			5,
			{ expanded: false },
			"r2",
		);
		const r2 = measureElementCached(
			"reasoning",
			{ text: "a".repeat(400), isStreaming: false },
			600,
			5,
			{ expanded: true },
			"r2",
		);
		expect(r2).not.toBe(r1);
		expect(r2.height).toBeGreaterThan(r1.height);
		expect(measureCache.hits).toBe(0);
	});

	it("streaming keys are never cached", async () => {
		const { measureElementCached } = await import("./registry");
		const { measureCache } = await import("./measure-cache");

		measureElementCached("markdown", "streaming text", 600, 5, undefined, "__streaming__-bubble");
		measureElementCached("markdown", "streaming text", 600, 5, undefined, "__streaming__-bubble");
		expect(measureCache.size).toBe(0);
		expect(measureCache.hits).toBe(0);
	});

	it("no specKey disables caching (uncached passthrough)", async () => {
		const { measureElementCached } = await import("./registry");
		const { measureCache } = await import("./measure-cache");

		const r1 = measureElementCached("markdown", "text", 600, 5, undefined, undefined);
		const r2 = measureElementCached("markdown", "text", 600, 5, undefined, undefined);
		// Both return valid results but nothing stored
		expect(r1.height).toBe(r2.height);
		expect(measureCache.size).toBe(0);
	});
});

describe("computeVListLayout with cache (performance)", () => {
	beforeEach(async () => {
		const { measureCache } = await import("./measure-cache");
		measureCache.clear();
	});

	it("second layout build hits cache for unchanged items (O(new) not O(window))", async () => {
		const { computeVListLayout } = await import("./vlist-pipeline");
		const { measureCache } = await import("./measure-cache");

		// Build 20 items
		const segments = Array.from({ length: 20 }, (_, i) => ({
			kind: "message" as const,
			msg: rowWithElements(
				{
					id: `msg-${i}`,
					role: "user" as const,
				},
				[{ type: "text", text: `Message ${i} with some content` }],
			),
		}));

		// First build: all misses
		measureCache.resetStats();
		computeVListLayout(segments, { contentWidth: 600, lod: 5 });
		const firstMisses = measureCache.misses;
		const firstHits = measureCache.hits;
		expect(firstMisses).toBe(20);
		expect(firstHits).toBe(0);

		// Second build with same items: all hits (simulates loadOlder rebuilding existing)
		measureCache.resetStats();
		computeVListLayout(segments, { contentWidth: 600, lod: 5 });
		const secondHits = measureCache.hits;
		const secondMisses = measureCache.misses;
		expect(secondHits).toBe(20);
		expect(secondMisses).toBe(0);
	});

	it("prepend pattern: new items miss, existing items hit", async () => {
		const { computeVListLayout } = await import("./vlist-pipeline");
		const { measureCache } = await import("./measure-cache");

		// Initial window: 10 items
		const existing = Array.from({ length: 10 }, (_, i) => ({
			kind: "message" as const,
			msg: rowWithElements(
				{
					id: `existing-${i}`,
					role: "user" as const,
				},
				[{ type: "text", text: `Existing msg ${i}` }],
			),
		}));

		computeVListLayout(existing, { contentWidth: 600, lod: 5 });

		// After loadOlder: 5 new + 10 existing
		const newer = Array.from({ length: 5 }, (_, i) => ({
			kind: "message" as const,
			msg: rowWithElements(
				{
					id: `new-${i}`,
					role: "user" as const,
				},
				[{ type: "text", text: `New msg ${i}` }],
			),
		}));
		const combined = [...newer, ...existing];

		measureCache.resetStats();
		computeVListLayout(combined, { contentWidth: 600, lod: 5 });
		// 5 new misses + 10 existing hits
		expect(measureCache.misses).toBe(5);
		expect(measureCache.hits).toBe(10);
	});

	it("large window (6000+ items) retains full working set — no LRU thrash regression", async () => {
		const { computeVListLayout } = await import("./vlist-pipeline");
		const { measureCache } = await import("./measure-cache");

		// Simulate a large narrator: 3000 messages → ~6000+ layout items (each user
		// message produces 1 message-bubble spec).
		const N = 6500;
		const segments = Array.from({ length: N }, (_, i) => ({
			kind: "message" as const,
			msg: rowWithElements(
				{
					id: `large-${i}`,
					role: "user" as const,
				},
				[{ type: "text", text: `Message ${i} content here` }],
			),
		}));

		// First build: all misses (populates cache with N entries)
		measureCache.resetStats();
		computeVListLayout(segments, { contentWidth: 600, lod: 5 });
		expect(measureCache.misses).toBe(N);
		expect(measureCache.hits).toBe(0);
		expect(measureCache.size).toBe(N);

		// Second build (simulates rebuild after prepend): ALL should hit cache
		measureCache.resetStats();
		computeVListLayout(segments, { contentWidth: 600, lod: 5 });
		expect(measureCache.hits).toBe(N);
		expect(measureCache.misses).toBe(0);

		// Third build with 500 new items prepended: only new items miss
		const prepended = Array.from({ length: 500 }, (_, i) => ({
			kind: "message" as const,
			msg: rowWithElements(
				{
					id: `prepend-${i}`,
					role: "user" as const,
				},
				[{ type: "text", text: `Prepended msg ${i}` }],
			),
		}));
		const combined = [...prepended, ...segments];

		measureCache.resetStats();
		computeVListLayout(combined, { contentWidth: 600, lod: 5 });
		expect(measureCache.misses).toBe(500); // only the new items
		expect(measureCache.hits).toBe(N); // all existing items hit
	});
});

function bodyFixture(
	source: "input.prompt" | "output.main",
	text: string,
): import("@shared/pretext-layout/tool-detail").ToolCappedDetail {
	return {
		kind: "capped",
		id: JSON.stringify(["fixture-call", source]),
		source,
		cap: source === "input.prompt" ? "code" : "agent-result",
		text,
		format: source === "input.prompt" ? "text" : "markdown",
		live: false,
		followTarget: { kind: "end" },
	};
}

describe("responsive usage cached measurements", () => {
	it("keys second-line presence and content at an unchanged width/document/key", async () => {
		const { measureElementCached } = await import("./registry");
		const data = { placement: "trailing" as const, text: "tokens" };
		const measure = (secondaryText?: string) =>
			measureElementCached(
				"turn-usage",
				{ ...data, ...(secondaryText ? { secondaryText } : {}) },
				600,
				5,
				undefined,
				"same-width-usage-cache-test",
				"same-doc",
			);
		const desktop = measure();
		const mobile = measure("cost A");
		const edited = measure("cost B");
		expect(mobile.height).toBeGreaterThan(desktop.height);
		expect(edited.height).toBe(mobile.height);
		expect(edited).not.toBe(mobile);
		expect((edited as import("./measure/measure-turn-usage").MeasuredTurnUsage).lines).toEqual([
			"tokens",
			"cost B",
		]);
		expect(measure()).toEqual(desktop);
	});
});
