import { describe, expect, test } from "bun:test";
import { decodeLegacyContent } from "@shared/narrator-blocks/decode";
import { toTurns } from "../projection/turns";

/**
 * A stored tool name that no provider alphabet accepts must not be replayed verbatim:
 * the whole request is rejected and the session can never send another turn.
 *
 * Reported as `[input[28].name] [invalid_string] Invalid 'input[28].name': string does not
 * match pattern` from the Codex Responses endpoint, on a session whose history contained a
 * call to a provider integration's own tool (`agy:update_steps`).
 */
function projectToolCall(name: string) {
	const envelope = decodeLegacyContent({
		id: "message",
		role: "assistant",
		contentJson: [{ type: "tool_use", id: "call_1", name, input: {} }],
		contentText: null,
		parentToolUseId: null,
		toolCalls: [
			{
				toolUseId: "call_1",
				toolName: name,
				inputJson: {},
				outputJson: { ok: true },
				status: "success",
			},
		],
	});
	const turns = toTurns([envelope], { strict: false }).turns;
	const assistant = turns[0];
	const results = turns[1];
	return {
		envelope,
		call: assistant?.kind === "assistant" ? assistant.items[0] : undefined,
		result: results?.kind === "tool_results" ? results.results[0] : undefined,
	};
}

describe("tool name replay", () => {
	test("a name outside the shared alphabet is rewritten on the call and its result", () => {
		const { call, result } = projectToolCall("agy:update_steps");
		expect(call).toMatchObject({ kind: "tool_call", name: "agy_update_steps" });
		expect(result).toMatchObject({ name: "agy_update_steps" });
	});

	test("the stored row keeps the original name", () => {
		const { envelope } = projectToolCall("agy:update_steps");
		expect(envelope.blocks[0]).toMatchObject({ kind: "tool", subtype: "agy:update_steps" });
	});

	test("an already valid name is replayed untouched", () => {
		const { call, result } = projectToolCall("Bash");
		expect(call).toMatchObject({ kind: "tool_call", name: "Bash" });
		expect(result).toMatchObject({ name: "Bash" });
	});
});
