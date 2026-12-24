import { describe, expect, test } from "bun:test";
import type { TreeMessage } from "@frontend/lib/api/types";
import { messageBody } from "@shared/narrator-blocks/message-blocks";
import { permissionResolvedPatch, toolCompletedPatch, toolStartedPatch } from "./vlist-live-events";
import { patchSubagentActivity, patchToolLiveOutput } from "./vlist-live-patch";

/** Two rows holding the same call id (a reused provider id), each in its own tool block. */
function rows(): TreeMessage[] {
	const row = (id: string, blockId: string) =>
		({
			id,
			narratorId: "n1",
			parentToolUseId: null,
			role: "assistant",
			contentText: null,
			createdAt: "2026-10-01T00:00:00.000Z",
			toolCalls: [],
			blocks: [
				{
					id: blockId,
					kind: "tool",
					subtype: null,
					phase: "open",
					revision: 0,
					wireId: "call_1",
					attemptId: null,
					hasOriginal: false,
					named: true,
					elements: [
						{ type: "tool_use", id: "call_1", name: "Bash", input: {}, status: "running" },
					],
				},
			],
		}) as unknown as TreeMessage;
	return [row("m1", "b-old"), row("m2", "b-new")];
}

const status = (messages: readonly TreeMessage[]) =>
	messages.map((message) => (messageBody(message)[0] as { status?: string }).status);

describe("tool lifecycle patches", () => {
	test("a frame naming its tool block patches only that block's row", () => {
		const patch = toolCompletedPatch({ toolUseId: "call_1", blockId: "b-old", status: "success" });
		const result = patch(rows());
		expect(result.changed).toBe(true);
		expect(status(result.messages)).toEqual(["success", "running"]);
	});

	test("a missing block, wrong wire id, or unbound duplicate never falls back by name", () => {
		const loaded = rows();
		for (const binding of [{}, { blockId: "b-gone" }, { blockId: "b-new", messageId: "m1" }]) {
			const result = toolCompletedPatch({ toolUseId: "call_1", status: "success", ...binding })(
				loaded,
			);
			expect(result.changed).toBe(false);
			expect(result.messages).toBe(loaded);
		}
		expect(patchToolLiveOutput(loaded, "call_1", { output: "wrong" }).messages).toBe(loaded);
		expect(
			toolCompletedPatch({ toolUseId: "call_1", status: "success", blockId: "b-new" })([loaded[0]])
				.changed,
		).toBe(false);
	});

	test("same message, reversed ledger order: only the named block and its own PK change", () => {
		const [old, recent] = rows();
		const both = [
			{
				...old,
				blocks: [...old.blocks, ...recent.blocks],
				toolCalls: ["new", "old"].map((id) => ({
					id,
					toolUseId: "call_1",
					toolName: "Bash",
					status: "running",
					executionAttempt: 2,
				})),
			},
		];
		Object.assign(messageBody(both[0])[0], { tcId: "old" });
		Object.assign(messageBody(both[0])[1], { tcId: "new" });
		const complete = toolCompletedPatch({
			toolUseId: "call_1",
			blockId: "b-old",
			status: "success",
			updatedInput: { command: "final" },
		})(both);
		expect(complete.messages[0].toolCalls[0]).toBe(both[0].toolCalls[0]);
		expect(complete.messages[0].toolCalls[1].status).toBe("success");
		expect(complete.messages[0].blocks[1]).toBe(both[0].blocks[1]);
		expect(messageBody(complete.messages[0])[0].inputJson).toEqual({ command: "final" });
		const replay = toolStartedPatch({
			toolUseId: "call_1",
			blockId: "b-old",
			input: { command: "stale", timeout: 12 },
			streamStartedAt: 12,
		})(complete.messages);
		expect(replay.messages).toBe(complete.messages);
		for (const binding of [
			{ toolCallId: "old", blockId: "b-new" },
			{ toolCallId: "old", executionAttempt: 1 },
		]) {
			expect(
				toolCompletedPatch({ toolUseId: "call_1", status: "fail", ...binding })(both).changed,
			).toBe(false);
		}
		const denied = permissionResolvedPatch({
			toolUseId: "call_1",
			requestId: "new",
			decision: "deny",
		})?.(both);
		expect(denied?.messages[0].toolCalls.map((tc) => tc.status)).toEqual(["fail", "running"]);
		expect(denied?.messages[0].blocks[0]).toBe(both[0].blocks[0]);
	});

	test("ambiguous child headers cannot overwrite a reused child tool id", () => {
		const loaded = rows().slice(0, 1);
		const header = {
			toolUseId: "child",
			toolName: "Read",
			status: "running",
			toolCallId: null,
			timing: null,
			createdAt: null,
		};
		const latestToolCalls = ["a", "b"].map((toolCallId) => ({ ...header, toolCallId }));
		messageBody(loaded[0])[0]._subagentActivity = {
			subagentNarratorId: "child",
			model: null,
			latestToolCalls,
		};
		const noMatch = patchSubagentActivity(loaded, "call_1", { ...header, status: "success" });
		expect(noMatch.messages).toBe(loaded);
		const result = patchSubagentActivity(loaded, "call_1", {
			...header,
			toolCallId: "b",
			status: "success",
		});
		expect(
			messageBody(result.messages[0])[0]._subagentActivity?.latestToolCalls.map(
				(call) => call.status,
			),
		).toEqual(["running", "success"]);
	});

	test("a reused parent id requires the child that actually owns its activity", () => {
		const loaded = rows();
		for (const row of loaded)
			messageBody(row)[0]._subagentActivity = {
				subagentNarratorId: row.id,
				model: null,
				latestToolCalls: [],
			};
		const header = {
			toolUseId: "child",
			toolName: "Read",
			status: "running",
			toolCallId: null,
			timing: null,
			createdAt: null,
		};
		expect(patchSubagentActivity(loaded, "call_1", header).messages).toBe(loaded);
		const result = patchSubagentActivity(loaded, "call_1", header, { subagentNarratorId: "m1" });
		expect(result.messages[1]).toBe(loaded[1]);
		expect(
			messageBody(result.messages[0])[0]._subagentActivity?.latestToolCalls[0]?.toolUseId,
		).toBe("child");
	});
});
