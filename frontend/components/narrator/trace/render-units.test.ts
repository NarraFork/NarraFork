import { describe, expect, test } from "bun:test";
import { messageBody, rowWithElements } from "@shared/narrator-blocks/message-blocks";
import { segmentMessages } from "../message/message-segments";
import type { NarratorMsg } from "../narrator-panel-types";
import { groupRenderUnits, groupToolRunItemsForLod, isRoundHeadMessage } from "./render-units";
import { recentRunSegmentMessageIds } from "./run-segments";

function toolMessage(
	messageId: string,
	toolUseId: string,
	reasoningText: string,
	opts: { status?: string } = {},
): NarratorMsg {
	return rowWithElements(
		{
			id: messageId,
			narratorId: "narrator-1",
			parentToolUseId: null,
			role: "assistant",
			contentText: null,
			toolCalls: [
				{
					id: `call-${toolUseId}`,
					toolUseId,
					toolName: "Read",
					status: opts.status ?? "success",
				},
			],
			createdAt: "2026-07-19T00:00:00.000Z",
		},
		[
			{ type: "reasoning", text: reasoningText },
			{ type: "tool_use", id: toolUseId, name: "Read", input: { file_path: "a.ts" } },
		],
	) as NarratorMsg;
}

function userMessage(messageId: string): NarratorMsg {
	return rowWithElements(
		{
			id: messageId,
			narratorId: "narrator-1",
			parentToolUseId: null,
			role: "user",
			contentText: "hi",
			toolCalls: [],
			createdAt: "2026-07-19T00:00:00.000Z",
		},
		[{ type: "text", text: "hi" }],
	) as NarratorMsg;
}

function toolRunItems(statuses: string[]) {
	const segments = segmentMessages(
		statuses.map((status, index) =>
			toolMessage(`message-${index}`, `tool-${index}`, "", { status }),
		),
	);
	const toolRun = segments.find((segment) => segment.kind === "tool-run");
	if (toolRun?.kind !== "tool-run") throw new Error("expected a tool-run segment");
	return toolRun.items;
}

describe("compact auxiliary grouping", () => {
	function auxiliary(id: string): NarratorMsg {
		return rowWithElements({ ...userMessage(id), role: "user", origin: "system" }, [
			{
				type: "system_injection",
				source: "silent_progress",
				modelText: "model reminder",
				body: { kind: "prose", text: "reminder" },
			},
		]) as NarratorMsg;
	}

	test("merges auxiliary with adjacent reasoning/tools without crossing human input", () => {
		const messages = [
			toolMessage("before", "first", "reason"),
			auxiliary("notice"),
			toolMessage("after", "second", "reason"),
			userMessage("human"),
			auxiliary("later"),
		];
		const segments = segmentMessages(messages);
		const units = groupRenderUnits(segments, true, { compactAuxiliaryContent: true });
		expect(units.map((unit) => unit.kind)).toEqual(["activity", "segment", "activity"]);
		if (units[0].kind !== "activity") throw new Error("expected activity");
		expect(units[0].items.map((item) => item.kind)).toEqual([
			"reasoning",
			"tool",
			"auxiliary",
			"reasoning",
			"tool",
		]);
		if (units[2].kind !== "activity") throw new Error("expected auxiliary activity");
		expect(units[2].items).toHaveLength(1);
		expect(groupRenderUnits(segments, true).filter((unit) => unit.kind === "segment")).toHaveLength(
			3,
		);
		expect(
			groupRenderUnits(segments, false, { compactAuxiliaryContent: true }).every(
				(unit) => unit.kind === "segment",
			),
		).toBe(true);
	});

	test("mixed assistant message preserves auxiliary and both answer positions", () => {
		const msg = rowWithElements({ ...userMessage("mixed"), role: "assistant" }, [
			{ type: "text", text: "before" },
			{
				type: "system_injection",
				source: "behavior_fence",
				modelText: "model",
				body: { kind: "prose", text: "reminder" },
			},
			{ type: "text", text: "after" },
		]) as NarratorMsg;
		const units = groupRenderUnits(
			segmentMessages([msg], { compactAuxiliaryContent: true }),
			true,
			{ compactAuxiliaryContent: true },
		);
		expect(units.map((unit) => unit.kind)).toEqual(["segment", "activity", "segment"]);
		expect(units[0]).toMatchObject({ kind: "segment", seg: { visibleBlockIndices: [0] } });
		expect(units[1]).toMatchObject({
			kind: "activity",
			items: [{ kind: "auxiliary", blockIndex: 1, sourceIndices: [1] }],
		});
		expect(units[2]).toMatchObject({ kind: "segment", seg: { visibleBlockIndices: [2] } });
		const filtered = groupRenderUnits([{ kind: "message", msg, visibleBlockIndices: [2] }], true, {
			compactAuxiliaryContent: true,
		});
		expect(filtered).toHaveLength(1);
		expect(filtered[0].kind).toBe("segment");
	});

	test("internal Send ignores the legacy subagent flag, shown and Bot sends keep bubbles", () => {
		const items = toolRunItems(["success", "success", "success"]);
		for (const item of items) {
			item.tc.toolName = "Send";
			item.isSubagent = true;
		}
		items[0].tc.inputJson = { id: "child", show_to_user: false };
		items[1].tc.inputJson = { id: "child", show_to_user: true };
		items[2].tc.inputJson = { user: "person" };
		const segment = {
			kind: "tool-run" as const,
			items,
			sourceMessages: items.map((item) => item.msg),
		};
		const units = groupRenderUnits([segment], true, { compactAuxiliaryContent: true });
		expect(units.map((unit) => unit.kind)).toEqual(["activity", "segment"]);
		expect(units[1]).toMatchObject({
			kind: "segment",
			seg: {
				items: [
					{ tc: { inputJson: { show_to_user: true } } },
					{ tc: { inputJson: { user: "person" } } },
				],
			},
		});
		expect(groupRenderUnits([segment], true)[0].kind).toBe("segment");
	});

	test("late async inbox state cannot regroup either low-LOD entry point", () => {
		const items = toolRunItems(["success"]);
		items[0].tc.toolName = "AskUserQuestion";
		items[0].tc.inputJson = { async: true };
		const segment = {
			kind: "tool-run" as const,
			items,
			sourceMessages: items.map((item) => item.msg),
		};
		for (const questionStatus of ["open", "answered", undefined]) {
			const opts = { compactAuxiliaryContent: true, resolveQuestionStatus: () => questionStatus };
			expect(groupRenderUnits([segment], true, opts)[0].kind).toBe("segment");
			expect(groupToolRunItemsForLod(items, undefined, opts)[0].kind).toBe("active");
		}
	});

	test("compact mode keeps the same delegation cards before and after launch", () => {
		const items = toolRunItems(["success", "running"]);
		for (const item of items) {
			item.tc.toolName = "Agent";
			item.isSubagent = true;
		}
		const units = groupRenderUnits(
			[{ kind: "tool-run", items, sourceMessages: items.map((item) => item.msg) }],
			true,
			{ compactAuxiliaryContent: true },
		);
		expect(units.map((unit) => unit.kind)).toEqual(["segment"]);
		expect(units[0]).toMatchObject({ seg: { items } });
	});

	test("recency includes auxiliary ids in the same run and legacy stays unchanged", () => {
		const messages = [
			userMessage("old-human"),
			toolMessage("old", "old-tool", ""),
			auxiliary("old-aux"),
			userMessage("new-human"),
			toolMessage("new", "new-tool", ""),
			auxiliary("new-aux"),
		];
		expect([...recentRunSegmentMessageIds(messages, 1, { compactAuxiliaryContent: true })]).toEqual(
			["new-aux", "new"],
		);
		expect([...recentRunSegmentMessageIds(messages, 1)]).toEqual(["new"]);
		expect(
			recentRunSegmentMessageIds(messages, 2, { compactAuxiliaryContent: true }).has("old-aux"),
		).toBe(true);
	});
});

describe("groupToolRunItemsForLod", () => {
	test("keeps a trailing live tool below earlier folded calls", () => {
		const groups = groupToolRunItemsForLod(toolRunItems(["success", "success", "running"]));

		expect(groups.map((group) => group.kind)).toEqual(["folded", "active"]);
		expect(groups[0]).toMatchObject({
			kind: "folded",
			startIndex: 0,
			items: [{ tc: { toolUseId: "tool-0" } }, { tc: { toolUseId: "tool-1" } }],
		});
		expect(groups[1]).toMatchObject({
			kind: "active",
			index: 2,
			item: { tc: { toolUseId: "tool-2" } },
		});
	});

	test("preserves interleaved active and completed positions", () => {
		const groups = groupToolRunItemsForLod(
			toolRunItems(["success", "running", "success", "pending", "success"]),
		);

		expect(groups.map((group) => group.kind)).toEqual([
			"folded",
			"active",
			"folded",
			"active",
			"folded",
		]);
		expect(
			groups.map((group) =>
				group.kind === "active" ? group.item.tc.toolUseId : group.items[0]?.tc.toolUseId,
			),
		).toEqual(["tool-0", "tool-1", "tool-2", "tool-3", "tool-4"]);
	});

	test("a pinned latest-tasks card stays a standalone card, in position", () => {
		// tool-2 is a COMPLETED call — only the pin keeps it out of the fold.
		const groups = groupToolRunItemsForLod(
			toolRunItems(["success", "success", "success", "success"]),
			"tool-2",
		);

		expect(groups.map((group) => group.kind)).toEqual(["folded", "active", "folded"]);
		expect(groups[1]).toMatchObject({
			kind: "active",
			index: 2,
			item: { tc: { status: "success" } },
		});
		expect(groups[0]).toMatchObject({ kind: "folded", items: [{}, {}] });
		expect(groups[2]).toMatchObject({ kind: "folded", items: [{}] });
	});

	test("an unknown pinned id changes nothing (fold behaves as before)", () => {
		const groups = groupToolRunItemsForLod(toolRunItems(["success", "success"]), "tool-missing");
		expect(groups.map((group) => group.kind)).toEqual(["folded"]);
	});

	test("AskUserQuestion stays a standalone card out of the fold", () => {
		function askRunItems() {
			const segments = segmentMessages([
				toolMessage("message-0", "tool-0", "", { status: "success" }),
				(() => {
					const msg = toolMessage("message-1", "ask-1", "", { status: "success" });
					msg.toolCalls = [
						{
							id: "call-ask-1",
							toolUseId: "ask-1",
							toolName: "AskUserQuestion",
							status: "success",
						},
					];
					Object.assign(
						msg,
						rowWithElements(
							msg,
							messageBody(msg).with(1, {
								type: "tool_use",
								id: "ask-1",
								name: "AskUserQuestion",
								input: { questions: [{ header: "Approach?", options: [] }] },
							}),
						),
					);
					return msg;
				})(),
				toolMessage("message-2", "tool-2", "", { status: "success" }),
			]);
			const toolRun = segments.find((segment) => segment.kind === "tool-run");
			if (toolRun?.kind !== "tool-run") throw new Error("expected a tool-run segment");
			return toolRun.items;
		}

		const groups = groupToolRunItemsForLod(askRunItems());
		expect(groups.map((group) => group.kind)).toEqual(["folded", "active", "folded"]);
		expect(groups[1]).toMatchObject({
			kind: "active",
			item: { tc: { toolUseId: "ask-1", toolName: "AskUserQuestion" } },
		});
	});

	test("Outline Ask splits only its own card out of adjacent ordinary calls", () => {
		const inputJson = { questions: [{ question: "Which approach?" }] };
		const ask = rowWithElements(
			{
				...toolMessage("message-ask", "ask-outline", ""),
				toolCalls: [{ toolUseId: "ask-outline", toolName: "Ask", inputJson, status: "success" }],
			},
			[{ type: "tool_use", id: "ask-outline", name: "Ask", input: inputJson }],
		) as NarratorMsg;
		const segments = segmentMessages([
			toolMessage("before", "before", ""),
			ask,
			toolMessage("after", "after", ""),
		]);
		const run = segments.find((segment) => segment.kind === "tool-run");
		if (run?.kind !== "tool-run") throw new Error("missing run");
		const groups = groupToolRunItemsForLod(run.items);
		expect(groups.map((group) => group.kind)).toEqual(["folded", "active", "folded"]);
		expect(
			groups.map((group) =>
				group.kind === "active" ? group.item.tc.toolUseId : group.items[0]?.tc.toolUseId,
			),
		).toEqual(["before", "ask-outline", "after"]);
		const units = groupRenderUnits(segments, true);
		expect(units.map((unit) => unit.kind)).toEqual(["activity", "segment", "activity"]);
		expect(
			units.flatMap((unit) =>
				unit.kind === "segment" && unit.seg.kind === "tool-run"
					? unit.seg.items.map((item) => item.tc.toolUseId)
					: [],
			),
		).toEqual(["ask-outline"]);
	});

	test("a denied ExitPlanMode stays a standalone card out of the fold", () => {
		const deniedPlan = toolMessage("message-plan", "plan-1", "", { status: "fail" });
		deniedPlan.toolCalls = [
			{
				id: "call-plan-1",
				toolUseId: "plan-1",
				toolName: "ExitPlanMode",
				status: "fail",
				permissionDenyMessage: "please split step two",
			},
		];
		Object.assign(
			deniedPlan,
			rowWithElements(
				deniedPlan,
				messageBody(deniedPlan).with(1, {
					type: "tool_use",
					id: "plan-1",
					name: "ExitPlanMode",
					input: { plan: "# Plan\\n\\nThe plan was rejected." },
				}),
			),
		);
		const units = groupRenderUnits(
			segmentMessages([
				toolMessage("message-0", "tool-0", "", { status: "success" }),
				deniedPlan,
				toolMessage("message-2", "tool-2", "", { status: "success" }),
			]),
			true,
		);
		const keptItems = units.flatMap((unit) =>
			unit.kind === "segment" && unit.seg.kind === "tool-run" ? unit.seg.items : [],
		);
		expect(keptItems).toMatchObject([
			{ tc: { toolUseId: "plan-1", toolName: "ExitPlanMode", status: "fail" } },
		]);
	});
});

describe("communication remains chronological conversation content", () => {
	function communicationMessage(messageId: string, status = "success"): NarratorMsg {
		const msg = toolMessage(messageId, "send-1", "", { status });
		Object.assign(
			msg,
			rowWithElements(msg, [
				{
					type: "tool_use",
					id: "send-1",
					name: "Send",
					input: { name: "worker", message: "**hello**" },
				},
			]),
		);
		msg.toolCalls = msg.toolCalls.map((tc) => ({ ...tc, toolName: "Send" }));
		return msg;
	}

	test.each([true, false])(
		"communication handoff deduplicates across boundaries (fold=%s)",
		(enabled) => {
			const persisted = communicationMessage("persisted");
			const live = communicationMessage("__streaming__", "running");
			for (const messages of [
				[persisted, userMessage("boundary"), live],
				[live, userMessage("boundary"), persisted],
			]) {
				const units = groupRenderUnits(segmentMessages(messages), enabled);
				const tools = units.flatMap((unit) =>
					unit.kind === "segment" && unit.seg.kind === "tool-run" ? unit.seg.items : [],
				);
				expect(tools).toHaveLength(1);
				expect(tools[0]?.msg.id).toBe("persisted");
				expect(tools[0]?.tc.status).toBe("success");
				expect(units.some((unit) => unit.kind === "activity")).toBe(false);
			}
		},
	);

	test.each([true, false])(
		"persisted retries are not mistaken for live twins (fold=%s)",
		(enabled) => {
			const units = groupRenderUnits(
				segmentMessages([communicationMessage("retry-one"), communicationMessage("retry-two")]),
				enabled,
			);
			const tools = units.flatMap((unit) =>
				unit.kind === "segment" && unit.seg.kind === "tool-run" ? unit.seg.items : [],
			);
			expect(tools.map((item) => item.msg.id)).toEqual(["retry-one", "retry-two"]);
		},
	);

	test("mixed completed tool groups exempt only Send and TeamStatus send/broadcast", () => {
		const items = toolRunItems(["success", "success", "success", "success", "success", "success"]);
		const names = ["Read", "Send", "Bash", "TeamStatus", "TeamStatus", "TeamStatus"];
		for (const [index, item] of items.entries()) {
			item.tc.toolName = names[index] ?? "Read";
			item.tc.inputJson = {
				action: index === 3 ? "send" : index === 4 ? "list" : "broadcast",
				message: "hello",
			};
		}
		const segments = [
			{ kind: "tool-run" as const, items, sourceMessages: items.map((item) => item.msg) },
		];
		const units = groupRenderUnits(segments, true);
		expect(units.map((unit) => unit.kind)).toEqual([
			"activity",
			"segment",
			"activity",
			"segment",
			"activity",
			"segment",
		]);
		expect(
			units.flatMap((unit) =>
				unit.kind === "activity"
					? unit.items.map((item) => (item.kind === "tool" ? item.tc.toolName : "reasoning"))
					: [],
			),
		).toEqual(["Read", "Bash", "TeamStatus"]);
		expect(groupToolRunItemsForLod(items).map((group) => group.kind)).toEqual([
			"folded",
			"active",
			"folded",
			"active",
			"folded",
			"active",
		]);
		const kept = units.flatMap((unit) =>
			unit.kind === "segment" && unit.seg.kind === "tool-run" ? unit.seg.items : [],
		);
		expect(kept.map((item) => item.tc.toolUseId)).toEqual(["tool-1", "tool-3", "tool-5"]);
	});

	test("reasoning, communication, answer, and tool activity keep original message order", () => {
		const units = groupRenderUnits(
			segmentMessages([
				toolMessage("before", "read-before", "first thought"),
				communicationMessage("sent"),
				userMessage("answer-boundary"),
				toolMessage("after", "read-after", "next thought"),
			]),
			true,
		);
		expect(units.map((unit) => unit.kind)).toEqual(["activity", "segment", "segment", "activity"]);
		expect(
			units.map((unit) =>
				unit.kind === "activity"
					? unit.sourceMessages[0]?.id
					: unit.seg.kind === "tool-run"
						? unit.seg.items[0]?.msg.id
						: unit.seg.kind === "message"
							? unit.seg.msg.id
							: "other",
			),
		).toEqual(["before", "sent", "answer-boundary", "after"]);
	});

	test("TeamStatus streamed action is recognized before full input is committed", () => {
		const items = toolRunItems(["running"]);
		const item = items[0];
		if (!item) throw new Error("missing tool item");
		item.tc.toolName = "TeamStatus";
		item.tc.inputJson = { _streamingFields: { action: "broadcast", message: "live" } };
		const units = groupRenderUnits(
			[{ kind: "tool-run", items, sourceMessages: items.map((item) => item.msg) }],
			true,
		);
		expect(units[0]?.kind).toBe("segment");
	});
});

describe("groupRenderUnits (L1/L2 unified activity fold)", () => {
	test("disabled → identity (one unit per segment)", () => {
		const segments = segmentMessages([
			toolMessage("message-1", "tool-1", "thought one"),
			toolMessage("message-2", "tool-2", "thought two"),
		]);
		const units = groupRenderUnits(segments, false);
		expect(units).toHaveLength(segments.length);
		expect(units.every((u) => u.kind === "segment")).toBe(true);
	});

	test("adjacent reasoning + tool segments fold into ONE activity unit, in order", () => {
		const segments = segmentMessages([
			toolMessage("message-1", "tool-1", "thought one"),
			toolMessage("message-2", "tool-2", "thought two"),
		]);
		// sanity: without folding these alternate message/tool-run
		expect(segments.map((s) => s.kind)).toEqual(["message", "tool-run", "message", "tool-run"]);

		const units = groupRenderUnits(segments, true);
		expect(units).toHaveLength(1);
		const unit = units[0];
		expect(unit.kind).toBe("activity");
		if (unit.kind !== "activity") return;
		expect(unit.items.map((i) => i.kind)).toEqual(["reasoning", "tool", "reasoning", "tool"]);
		expect(unit.sourceMessages.map((m) => m.id)).toEqual(["message-1", "message-2"]);
		// item-level keys are stable (toolUseId for tools) for future animation
		const toolItems = unit.items.filter((i) => i.kind === "tool");
		expect(toolItems.map((i) => (i.kind === "tool" ? i.tc.toolUseId : null))).toEqual([
			"tool-1",
			"tool-2",
		]);
		const reasoningItems = unit.items.filter((i) => i.kind === "reasoning");
		expect(reasoningItems.map((i) => `r-${i.msg.id}-${i.blockIndex}`)).toEqual([
			"r-message-1-0",
			"r-message-2-0",
		]);
	});

	test("text content flushes the activity group (text is NOT folded)", () => {
		const msgWithText: NarratorMsg = rowWithElements(
			{
				id: "message-text",
				narratorId: "narrator-1",
				parentToolUseId: null,
				role: "assistant",
				contentText: "answer body",
				toolCalls: [
					{ id: "call-tool-x", toolUseId: "tool-x", toolName: "Read", status: "success" },
				],
				createdAt: "2026-07-19T00:00:00.000Z",
			},
			[
				{ type: "reasoning", text: "thinking" },
				{ type: "text", text: "answer body" },
				{ type: "tool_use", id: "tool-x", name: "Read", input: { file_path: "a.ts" } },
			],
		) as NarratorMsg;
		const segments = segmentMessages([
			toolMessage("message-1", "tool-1", "thought one"),
			msgWithText,
		]);
		const units = groupRenderUnits(segments, true);
		// The text message segment must remain a plain message unit, not folded.
		const kinds = units.map((u) => u.kind);
		expect(kinds).toContain("segment");
		// The activity unit (if any) must not contain the text block.
		const activity = units.find((u) => u.kind === "activity");
		if (activity && activity.kind === "activity") {
			expect(
				activity.items.every(
					(i) =>
						!(i.kind === "reasoning" && i.msg.id === "message-text" && i.block.type === "text"),
				),
			).toBe(true);
		}
	});

	test("extracts reasoning from a mixed reasoning/text segment without folding the text", () => {
		const mixedMessage: NarratorMsg = rowWithElements(
			{
				id: "message-mixed",
				narratorId: "narrator-1",
				parentToolUseId: null,
				role: "assistant",
				contentText: "visible answer body",
				toolCalls: [
					{
						id: "call-tool-mixed",
						toolUseId: "tool-mixed",
						toolName: "Read",
						status: "success",
					},
				],
				createdAt: "2026-07-19T00:00:00.000Z",
			},
			[
				{ type: "reasoning", text: "reasoning before the answer" },
				{ type: "text", text: "visible answer body" },
				{ type: "tool_use", id: "tool-mixed", name: "Read", input: { file_path: "a.ts" } },
			],
		) as NarratorMsg;

		const segments = segmentMessages([mixedMessage]);
		expect(segments.map((segment) => segment.kind)).toEqual(["message", "tool-run"]);

		const units = groupRenderUnits(segments, true);
		expect(units.map((unit) => unit.kind)).toEqual(["activity", "segment", "activity"]);
		expect(units[0]).toMatchObject({
			kind: "activity",
			items: [{ kind: "reasoning", blockIndex: 0 }],
		});
		expect(units[1]).toMatchObject({
			kind: "segment",
			seg: { kind: "message", visibleBlockIndices: [1] },
		});
		expect(units[2]).toMatchObject({
			kind: "activity",
			items: [{ kind: "tool", blockIndex: 2 }],
		});
	});

	test("a RUNNING tool folds too, so the hand-off changes nothing visually", () => {
		// Live content used to be excluded here, which meant it rendered as a full
		// card and was swapped for a trace row the instant it persisted — a change of
		// element identity (bordered Paper + 16px icon at x=10 → borderless 18.8px row
		// + 14px icon at x=18), hence the icon jump. Folding it from the start removes
		// the swap instead of trying to animate it.
		const segments = segmentMessages([
			toolMessage("message-1", "tool-1", "thought one"),
			toolMessage("message-2", "tool-2", "thought two", { status: "running" }),
		]);
		const units = groupRenderUnits(segments, true);
		expect(units.map((u) => u.kind)).toEqual(["activity"]);
		const activity = units[0];
		if (activity.kind !== "activity") return;
		expect(activity.items.some((i) => i.kind === "tool" && i.tc.toolUseId === "tool-2")).toBe(true);
	});

	test("a tool AWAITING A PERMISSION decision stays a row of the trace", () => {
		// It used to be split out as a standalone card, which made one call change
		// component twice (row → card on the request, card → row on the decision). The
		// adapter now drills the row open onto the card that hosts the form, so the
		// grouper must keep the call exactly where its siblings are.
		const segments = segmentMessages([
			toolMessage("message-1", "tool-1", "thought one"),
			toolMessage("message-2", "tool-2", "thought two", { status: "pending" }),
		]);
		const units = groupRenderUnits(segments, true);
		expect(units.some((u) => u.kind === "segment" && u.seg.kind === "tool-run")).toBe(false);
		const folded = units.filter((u) => u.kind === "activity");
		expect(
			folded.some((u) => u.items.some((i) => i.kind === "tool" && i.tc.toolUseId === "tool-2")),
		).toBe(true);
	});

	test("streaming reasoning folds, and its row key survives persistence", () => {
		// The key must not derive from msg.id: a live run owns "__streaming__" and
		// gains a real id when stored, so an id-derived key would change at the
		// hand-off and React would rebuild a row whose content merely settled.
		const reasoningMessage = (id: string): NarratorMsg =>
			rowWithElements(
				{
					id,
					narratorId: "narrator-1",
					parentToolUseId: null,
					role: "assistant",
					contentText: null,
					toolCalls: [],
					createdAt: "2026-07-19T00:00:00.000Z",
				},
				[{ type: "reasoning", text: "weighing the options" }],
			) as unknown as NarratorMsg;

		const liveUnits = groupRenderUnits(segmentMessages([reasoningMessage("__streaming__")]), true);
		const persistedUnits = groupRenderUnits(segmentMessages([reasoningMessage("real-id")]), true);

		expect(liveUnits[0]?.kind).toBe("activity");
		expect(persistedUnits[0]?.kind).toBe("activity");
		if (liveUnits[0]?.kind !== "activity" || persistedUnits[0]?.kind !== "activity") return;

		const keyOf = (unit: typeof liveUnits) => {
			const first = unit[0];
			if (first?.kind !== "activity") return null;
			const item = first.items[0];
			if (item?.kind !== "reasoning") return null;
			return `${item.stableKeyBase}-${item.stableKeyOffset}`;
		};
		expect(keyOf(liveUnits)).toBe(keyOf(persistedUnits));
		expect(keyOf(liveUnits)).toBe("run0-0");
	});

	test("reasoning runs get distinct key bases within one unit", () => {
		// Two runs separated by a tool: each needs its own base, or their rows would
		// collide on the same React key.
		const segments = segmentMessages([
			toolMessage("message-1", "tool-1", "first thought"),
			toolMessage("message-2", "tool-2", "second thought"),
		]);
		const units = groupRenderUnits(segments, true);
		expect(units).toHaveLength(1);
		if (units[0]?.kind !== "activity") return;
		const bases = units[0].items
			.filter((i) => i.kind === "reasoning")
			.map((i) => (i.kind === "reasoning" ? i.stableKeyBase : null));
		expect(bases).toEqual(["run0", "run1"]);
	});

	test("user message flushes the group", () => {
		const segments = segmentMessages([
			toolMessage("message-1", "tool-1", "thought one"),
			userMessage("user-1"),
			toolMessage("message-2", "tool-2", "thought two"),
		]);
		const units = groupRenderUnits(segments, true);
		const kinds = units.map((u) => u.kind);
		// activity, then user message segment, then activity again
		expect(kinds[0]).toBe("activity");
		expect(kinds).toContain("segment");
		expect(kinds[kinds.length - 1]).toBe("activity");
	});

	test("pure reasoning message (no tool) still folds into an activity unit", () => {
		const reasoningOnly: NarratorMsg = rowWithElements(
			{
				id: "message-r",
				narratorId: "narrator-1",
				parentToolUseId: null,
				role: "assistant",
				contentText: null,
				toolCalls: [],
				createdAt: "2026-07-19T00:00:00.000Z",
			},
			[{ type: "reasoning", text: "just thinking" }],
		) as NarratorMsg;
		const segments = segmentMessages([reasoningOnly]);
		const units = groupRenderUnits(segments, true);
		expect(units).toHaveLength(1);
		expect(units[0].kind).toBe("activity");
		if (units[0].kind === "activity") {
			expect(units[0].items.map((i) => i.kind)).toEqual(["reasoning"]);
		}
	});

	test("active question Await keeps its answer card outside the low-LOD trace", () => {
		for (const status of ["running", "executing", "success"]) {
			for (const type of ["question", "agent", "bash"]) {
				const wait = toolMessage("wait-message", "wait", "");
				Object.assign(
					wait,
					rowWithElements(wait, [{ type: "tool_use", id: "wait", name: "Await", input: {} }]),
				);
				const call = wait.toolCalls?.[0];
				if (!call) throw new Error("Missing fixture tool call");
				wait.toolCalls = [{ ...call, toolName: "Await", status, inputJson: { type, id: "q1" } }];
				const units = groupRenderUnits(
					segmentMessages([
						toolMessage("before", "before", ""),
						wait,
						toolMessage("after", "after", ""),
					]),
					true,
				);
				const kept = units.filter((unit) => unit.kind === "segment");
				expect(kept.length).toBe(type === "question" && status !== "success" ? 1 : 0);
				if (kept[0]?.kind === "segment" && kept[0].seg.kind === "tool-run") {
					expect(kept[0].seg.items.map((item) => item.tc.toolUseId)).toEqual(["wait"]);
				}
			}
		}
	});

	test("keepToolUseIds keeps ONE call out of the fold, neighbours still fold", () => {
		// Three tool segments: only the middle call's tool-use id is in the keep set.
		// It must stay a plain segment (its card renders in full) while the two
		// neighbours fold into their own activity units on either side.
		const segments = segmentMessages([
			toolMessage("message-1", "tool-1", "thought one"),
			toolMessage("message-2", "tool-2", "thought two"),
			toolMessage("message-3", "tool-3", "thought three"),
		]);
		const units = groupRenderUnits(segments, true, {
			keepToolUseIds: new Set(["tool-2"]),
		});

		expect(units.map((u) => u.kind)).toEqual(["activity", "segment", "activity"]);
		const kept = units[1];
		if (kept.kind !== "segment" || kept.seg.kind !== "tool-run")
			throw new Error("expected tool-run segment");
		expect(kept.seg.items.map((i) => i.tc.toolUseId)).toEqual(["tool-2"]);
		// The kept call must not also appear inside a folded unit.
		for (const unit of units) {
			if (unit.kind !== "activity") continue;
			expect(unit.items.some((i) => i.kind === "tool" && i.tc.toolUseId === "tool-2")).toBe(false);
		}
	});

	/**
	 * ⚠️ The bug this pins down: a kept call used to take its WHOLE tool-run out of
	 * the fold, so its siblings never became trace rows. Downstream, a plain
	 * tool-run at L1/L2 collapses to a `tool-run-count` — an anonymous "tool calls
	 * ×N" line — so pinning one call silently erased the identity of every call
	 * beside it. Splitting per item keeps the neighbours as named rows.
	 */
	test("a kept call does NOT drag its sibling calls out of the fold", () => {
		// One message issuing three calls in a single run; only the middle is kept.
		const runMessage: NarratorMsg = rowWithElements(
			{
				id: "message-run",
				narratorId: "narrator-1",
				parentToolUseId: null,
				role: "assistant",
				contentText: null,
				toolCalls: [
					{ id: "call-a", toolUseId: "tool-a", toolName: "Read", status: "success" },
					{ id: "call-pinned", toolUseId: "tool-pinned", toolName: "Write", status: "success" },
					{ id: "call-c", toolUseId: "tool-c", toolName: "Bash", status: "success" },
				],
				createdAt: "2026-07-19T00:00:00.000Z",
			},
			[
				{ type: "tool_use", id: "tool-a", name: "Read", input: { file_path: "a.ts" } },
				{ type: "tool_use", id: "tool-pinned", name: "Write", input: { file_path: "b.ts" } },
				{ type: "tool_use", id: "tool-c", name: "Bash", input: { command: "ls" } },
			],
		) as NarratorMsg;

		const units = groupRenderUnits(segmentMessages([runMessage]), true, {
			keepToolUseIds: new Set(["tool-pinned"]),
		});

		// Source order survives: folded before, kept card, folded after.
		expect(units.map((u) => u.kind)).toEqual(["activity", "segment", "activity"]);
		const foldedIds = units.flatMap((unit) =>
			unit.kind === "activity"
				? unit.items.flatMap((item) => (item.kind === "tool" ? [item.tc.toolUseId] : []))
				: [],
		);
		expect(foldedIds).toEqual(["tool-a", "tool-c"]);
		const kept = units[1];
		if (kept.kind !== "segment" || kept.seg.kind !== "tool-run")
			throw new Error("expected tool-run segment");
		expect(kept.seg.items.map((i) => i.tc.toolUseId)).toEqual(["tool-pinned"]);
		// Every folded unit reports the message it came from, so its key and the L5
		// recency window still resolve.
		for (const unit of units) {
			if (unit.kind !== "activity") continue;
			expect(unit.sourceMessages.map((m) => m.id)).toEqual(["message-run"]);
		}
	});

	test("a permission-blocked call does not split its trace", () => {
		const segments = segmentMessages([
			toolMessage("message-0", "tool-0", "why"),
			toolMessage("message-1", "tool-1", "", { status: "pending" }),
			toolMessage("message-2", "tool-2", ""),
		]);
		const units = groupRenderUnits(segments, true);
		// groupRenderUnits wraps tool-run segments as { kind: "segment", seg: {...} }.
		const keptItems = units.flatMap((unit) =>
			unit.kind === "segment" && unit.seg.kind === "tool-run" ? unit.seg.items : [],
		);
		expect(keptItems).toEqual([]);
		// All three calls stay in ONE trace, in source order, so the blocked call keeps its
		// position between its neighbours while its row is drilled open.
		const activity = units.filter((unit) => unit.kind === "activity");
		expect(activity).toHaveLength(1);
		const toolIds =
			activity[0]?.kind === "activity"
				? activity[0].items.flatMap((item) => (item.kind === "tool" ? [item.tc.toolUseId] : []))
				: [];
		expect(toolIds).toEqual(["tool-0", "tool-1", "tool-2"]);
	});

	test("AskUserQuestion keeps its card out of the activity fold", () => {
		const segments = segmentMessages([
			toolMessage("message-0", "tool-0", "why"),
			(() => {
				const msg = toolMessage("message-1", "ask-1", "");
				msg.toolCalls = [
					{
						id: "call-ask-1",
						toolUseId: "ask-1",
						toolName: "AskUserQuestion",
						status: "success",
					},
				];
				Object.assign(
					msg,
					rowWithElements(
						msg,
						messageBody(msg).with(1, {
							type: "tool_use",
							id: "ask-1",
							name: "AskUserQuestion",
							input: { questions: [{ header: "Approach?", options: [] }] },
						}),
					),
				);
				return msg;
			})(),
			toolMessage("message-2", "tool-2", ""),
		]);
		const units = groupRenderUnits(segments, true);
		const keptItems = units.flatMap((unit) =>
			unit.kind === "segment" && unit.seg.kind === "tool-run" ? unit.seg.items : [],
		);
		expect(keptItems).toMatchObject([{ tc: { toolUseId: "ask-1", toolName: "AskUserQuestion" } }]);
	});

	test("an empty / absent keep set changes nothing about the fold", () => {
		const segments = segmentMessages([
			toolMessage("message-0", "tool-0", "why"),
			toolMessage("message-1", "tool-1", ""),
		]);
		expect(groupRenderUnits(segments, true).map((unit) => unit.kind)).toEqual(
			groupRenderUnits(segments, true, { keepToolUseIds: new Set() }).map((unit) => unit.kind),
		);
	});
});

// ── 轮首不能被吸进 activity 单元 ──────────────────────────────────

describe("轮首保持独立 segment（导航轨跳转前提）", () => {
	/**
	 * 子代理派发任务的那条 user 消息带一个结构化 `system_injection` 块。
	 * `compactAuxiliaryContent` 会把它视作 auxiliary 内容 —— 于是一条**用户消息**
	 * 被拆成 activity 的一部分，顶层 spec 序列里再也没有轮首，导航轨
	 * 跳不到它（实测：LOD ≤2 的子代理会话里连气泡都消失了）。
	 */
	const taskRow = (): NarratorMsg =>
		rowWithElements(
			{
				id: "task",
				narratorId: "narrator-1",
				parentToolUseId: null,
				role: "user",
				contentText: "只读代码调查",
				origin: "assistant",
				originLabel: "agentMessage:explore",
				createdAt: "2026-07-19T00:00:00.000Z",
			},
			[
				{ type: "text", text: "只读代码调查" },
				{
					type: "system_injection",
					source: "subagent_message",
					modelText: "只读代码调查",
					body: { kind: "prose", text: "只读代码调查" },
				},
			],
		) as unknown as NarratorMsg;

	test("user 消息在 compactAuxiliaryContent 下仍是独立 segment", () => {
		const units = groupRenderUnits(
			segmentMessages([taskRow()], { compactAuxiliaryContent: true }),
			true,
			{
				compactAuxiliaryContent: true,
			},
		);
		expect(units.map((unit) => unit.kind)).toEqual(["segment"]);
	});

	test("它夹在两条 assistant 消息之间也不会被合并", () => {
		const messages = [
			toolMessage("before", "first", "reason"),
			taskRow(),
			toolMessage("after", "second", "reason"),
		];
		const units = groupRenderUnits(
			segmentMessages(messages, { compactAuxiliaryContent: true }),
			true,
			{ compactAuxiliaryContent: true },
		);
		expect(units.map((unit) => unit.kind)).toEqual(["activity", "segment", "activity"]);
	});
});

describe("L1 finished-round fold", () => {
	function assistantText(messageId: string, text: string, createdAt: string): NarratorMsg {
		return rowWithElements(
			{
				id: messageId,
				narratorId: "narrator-1",
				parentToolUseId: null,
				role: "assistant",
				contentText: null,
				toolCalls: [],
				createdAt,
			},
			[{ type: "text", text }],
		) as NarratorMsg;
	}
	function userAt(messageId: string, createdAt: string): NarratorMsg {
		return { ...userMessage(messageId), createdAt } as NarratorMsg;
	}
	function stepWithText(messageId: string, toolUseId: string): NarratorMsg {
		return rowWithElements(
			{
				id: messageId,
				narratorId: "narrator-1",
				parentToolUseId: null,
				role: "assistant",
				contentText: null,
				toolCalls: [{ id: `call-${toolUseId}`, toolUseId, toolName: "Read", status: "success" }],
				createdAt: "2026-07-19T00:00:10.000Z",
			},
			[
				{ type: "reasoning", text: "**Look**\n\nfirst" },
				{ type: "text", text: "Let me check the file." },
				{ type: "tool_use", id: toolUseId, name: "Read", input: { file_path: "a.ts" } },
			],
		) as NarratorMsg;
	}
	const messages = () => [
		userAt("u1", "2026-07-19T00:00:00.000Z"),
		stepWithText("a1", "t1"),
		assistantText("a2", "All done.", "2026-07-19T00:01:05.000Z"),
		userAt("u2", "2026-07-19T00:02:00.000Z"),
		toolMessage("a3", "t3", "thinking"),
		assistantText("a4", "Still going.", "2026-07-19T00:02:30.000Z"),
	];
	const shape = (units: ReturnType<typeof groupRenderUnits>) =>
		units.map((unit) =>
			unit.kind === "activity"
				? `activity[${unit.items.map((item) => item.kind).join(",")}]${unit.roundFold ? "+round" : ""}`
				: unit.seg.kind === "message"
					? `msg:${unit.seg.msg.id}`
					: "tool-run",
		);

	test("folds a finished round's process, text included, and keeps the latest round as is", () => {
		const units = groupRenderUnits(segmentMessages(messages()), true, {
			foldFinishedRounds: true,
		});
		expect(shape(units)).toEqual([
			"msg:u1",
			"activity[reasoning,text,tool]+round",
			"msg:a2",
			"msg:u2",
			"activity[reasoning,tool]",
			"msg:a4",
		]);
		const fold = units[1];
		if (fold?.kind !== "activity") throw new Error("expected the round fold");
		expect(fold.roundFold).toEqual({ durationMs: 65_000 });
		const text = fold.items[1];
		expect(text).toMatchObject({ kind: "text", text: "Let me check the file.", blockIndex: 1 });
	});

	test("an optional tool's load notice stays visible without starting a round", () => {
		for (const type of ["tool_loaded", "tool_unloaded"]) {
			// What `/load` writes: a user row without an origin.
			const notice = rowWithElements(
				{ ...userAt("n1", "2026-07-19T00:00:40.000Z"), contentText: "[notice]" },
				[{ type, toolName: "recall", toolNames: ["Recall"], text: "[notice]" }],
			) as NarratorMsg;
			expect(isRoundHeadMessage(notice)).toBe(false);
			const [u1, a1, a2, u2, ...rest] = messages();
			const latest = groupRenderUnits(segmentMessages([u1, a1, notice, a2]), true, {
				foldFinishedRounds: true,
			});
			// The round is still open: nothing of it folds because of the notice.
			expect(latest.some((unit) => unit.kind === "activity" && unit.roundFold)).toBe(false);
			const units = groupRenderUnits(segmentMessages([u1, a1, notice, a2, u2, ...rest]), true, {
				foldFinishedRounds: true,
			});
			expect(shape(units)).toEqual([
				"msg:u1",
				"activity[reasoning,text,tool]+round",
				"msg:n1",
				"msg:a2",
				"msg:u2",
				"activity[reasoning,tool]",
				"msg:a4",
			]);
		}
	});

	test("L2 grouping (no round fold) leaves the text where it was", () => {
		const units = groupRenderUnits(segmentMessages(messages()), true);
		expect(shape(units)).toEqual([
			"msg:u1",
			"activity[reasoning]",
			"msg:a1",
			"activity[tool]",
			"msg:a2",
			"msg:u2",
			"activity[reasoning,tool]",
			"msg:a4",
		]);
	});

	test("folds each text block as its own row", () => {
		const twoBlocks = rowWithElements(
			{
				id: "a1",
				narratorId: "narrator-1",
				parentToolUseId: null,
				role: "assistant",
				contentText: null,
				toolCalls: [{ id: "call-t1", toolUseId: "t1", toolName: "Read", status: "success" }],
				createdAt: "2026-07-19T00:00:10.000Z",
			},
			[
				{ type: "text", text: "First note." },
				{ type: "text", text: "Second note." },
				{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } },
			],
		) as NarratorMsg;
		const units = groupRenderUnits(
			segmentMessages([
				userAt("u1", "2026-07-19T00:00:00.000Z"),
				twoBlocks,
				assistantText("a2", "All done.", "2026-07-19T00:01:05.000Z"),
				userAt("u2", "2026-07-19T00:02:00.000Z"),
			]),
			true,
			{ foldFinishedRounds: true },
		);
		const fold = units.find((unit) => unit.kind === "activity");
		if (fold?.kind !== "activity") throw new Error("expected the round fold");
		expect(
			fold.items
				.filter((item) => item.kind === "text")
				.map((item) => [item.blockIndex, item.kind === "text" ? item.text : ""]),
		).toEqual([
			[0, "First note."],
			[1, "Second note."],
		]);
	});

	test("a round whose only reply is its final text folds nothing", () => {
		const units = groupRenderUnits(
			segmentMessages([
				userAt("u1", "2026-07-19T00:00:00.000Z"),
				assistantText("a1", "Hello.", "2026-07-19T00:00:02.000Z"),
				userAt("u2", "2026-07-19T00:00:05.000Z"),
			]),
			true,
			{ foldFinishedRounds: true },
		);
		expect(shape(units)).toEqual(["msg:u1", "msg:a1", "msg:u2"]);
	});
});
