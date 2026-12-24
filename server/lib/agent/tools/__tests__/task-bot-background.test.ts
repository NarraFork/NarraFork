import { expect, mock, spyOn, test } from "bun:test";
import * as subagent from "@server/services/narrator-subagent";
import type { ToolContext } from "../../types";
import { agentTool } from "../task";

test("bots and ordinary narrators launch the same independent task with no implicit prompt", async () => {
	const runner = spyOn(subagent, "runSubagent").mockResolvedValue("session link");
	try {
		for (const bot of [true, false]) {
			const ctx: ToolContext = {
				narratorId: "parent",
				cwd: "/worktree",
				signal: new AbortController().signal,
				locale: "en",
				bot,
				currentToolUseId: "agent-use",
				toolCallBinding: { toolCallId: "row", attempt: 1 },
				updateExecutionLease: {
					kind: "ordinary",
					setNarratorId: mock(() => {}),
					transfer: mock(() => true),
					release: mock(() => {}),
				},
				requestPermission: async () => ({ behavior: "allow" }),
			};
			const result = await agentTool.execute(
				{ title: "Release note", task: "Check the release note" },
				ctx,
			);
			expect(result.output).toBe("session link");
			const launch = runner.mock.calls.at(-1)?.[0];
			expect(launch).toMatchObject({
				task: "Check the release note",
				subagentType: "general",
				inheritCapabilities: true,
			});
			expect(launch?.capabilities).toBeUndefined();
			expect(launch?.prompt).toBeUndefined();
			expect(launch).not.toHaveProperty("background");
			expect(launch).not.toHaveProperty("takeoverByUser");
		}
	} finally {
		runner.mockRestore();
	}
});
