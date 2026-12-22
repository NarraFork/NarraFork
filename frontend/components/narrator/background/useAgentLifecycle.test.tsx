import { describe, expect, test } from "bun:test";
import {
	BACKGROUND_TASK_LIST_OUTPUT_PREVIEW_CHARS,
	type BackgroundTaskListItem,
} from "@shared/background-task-list";
import { renderToStaticMarkup } from "react-dom/server";
import {
	type AgentLifecycle,
	AgentLifecycleProvider,
	useAgentLifecycle,
} from "./useAgentLifecycle";

const startedAt = "2026-01-01T00:00:00Z";
const completedAt = "2026-01-01T00:01:00Z";
function agent(overrides: Partial<BackgroundTaskListItem> = {}): BackgroundTaskListItem {
	return {
		id: "task",
		type: "agent",
		status: "completed",
		effectiveStatus: "completed",
		currentNarratorStatus: "idle",
		activeChildTaskCount: 0,
		canCancelActiveWork: false,
		command: null,
		exitCode: null,
		toolUseId: "tool",
		subagentNarratorId: "child",
		subagentType: "general",
		alias: "alias",
		title: "title",
		output: "done",
		outputBytes: 4,
		outputTruncated: false,
		outputPreviewTruncated: false,
		startedAt,
		completedAt,
		createdAt: startedAt,
		legacy: false,
		...overrides,
	};
}

function read(
	tasks: BackgroundTaskListItem[] | undefined,
	toolUseId?: string | null,
	sessionId?: string,
	partial = false,
): AgentLifecycle | undefined {
	let value: AgentLifecycle | undefined;
	function Card() {
		value = useAgentLifecycle(toolUseId, sessionId);
		return null;
	}
	renderToStaticMarkup(
		<AgentLifecycleProvider tasks={tasks} partial={partial}>
			<Card />
		</AgentLifecycleProvider>,
	);
	return value;
}

describe("paint-only agent lifecycle", () => {
	test("independent sessions have no provider tool id or guaranteed completion stamp", () => {
		const row = agent({ id: "child", toolUseId: null, legacy: true, completedAt: null });
		expect(read([row], "tool", "child", true)).toEqual({
			status: "completed",
			startedAt,
			completedAt: null,
			output: null,
		});
		expect(read([row], "tool")).toBeUndefined();
		expect(read([row], null, "alias")).toBeUndefined();
		expect(read([agent({ subagentNarratorId: null })], null, "task")?.status).toBe("completed");
	});

	test("never guesses across missing, disabled, ambiguous or conflicting identities", () => {
		const row = agent();
		const repeated = agent({ id: "second", subagentNarratorId: "other", output: "other" });
		expect(read([row], "tool")?.output).toBe("done");
		expect(read([row], "tool", undefined, true)).toBeUndefined();
		expect(read([row], "tool", "missing")).toBeUndefined();
		expect(read([row], "other", "child")).toBeUndefined();
		expect(read([row], null, "task")).toBeUndefined();
		expect(read([row, repeated], "tool")).toBeUndefined();
		expect(read([repeated, row], "tool", "other")?.output).toBe("other");
		expect(read([row, agent({ id: "again" })], null, "child")).toBeUndefined();
		expect(read([row])).toBeUndefined();
		expect(read([], "tool", "child")).toBeUndefined();
		expect(read(undefined, "tool", "child")).toBeUndefined();
	});

	test("the nearest panel owns the result, including disabled and standalone views", () => {
		function Card() {
			return <span>{useAgentLifecycle("tool")?.output ?? "unknown"}</span>;
		}
		const html = renderToStaticMarkup(
			<>
				<Card />
				<AgentLifecycleProvider tasks={[agent()]}>
					<Card />
					<AgentLifecycleProvider tasks={undefined}>
						<Card />
					</AgentLifecycleProvider>
				</AgentLifecycleProvider>
			</>,
		);
		expect(html).toBe("<span>unknown</span><span>done</span><span>unknown</span>");
	});

	test("ignores watch observations and non-agent rows even with matching ids", () => {
		const unrelated = [
			agent({ id: "w", command: '[watch] agent "child"' }),
			agent({ id: "b", type: "bash" }),
			agent({ id: "t", type: "transfer" }),
		];
		expect(read(unrelated, "tool", "child")).toBeUndefined();
		expect(read([...unrelated, agent()], "tool")?.status).toBe("completed");
	});

	test("reconciled activity and changed outcomes never reuse an earlier end time or result", () => {
		for (const status of ["running", "continued", "child_running", "taken_over", "failed"]) {
			expect(read([agent({ effectiveStatus: status })], "tool")).toEqual({
				status,
				startedAt,
				completedAt: null,
				output: null,
			});
		}
		expect(read([agent({ effectiveStatus: "unknown" })], "tool")).toBeUndefined();
		for (const stamp of ["invalid", "2025-12-31T23:59:59Z"]) {
			expect(read([agent({ completedAt: stamp })], "tool")).toMatchObject({
				completedAt: null,
				output: null,
			});
		}
		for (const status of ["completed", "failed", "timeout", "cancelled"]) {
			expect(read([agent({ status, effectiveStatus: "" })], "tool")).toEqual({
				status,
				startedAt,
				completedAt,
				output: "done",
			});
		}
	});

	test("omits launch receipts and supplies only bounded nonempty terminal previews", () => {
		const envelope = "<subagent_id>alias</subagent_id>\n\n";
		for (const output of [
			null,
			"  ",
			envelope,
			`${envelope}[Alias](nf-agent://open?id=child)`,
			`${envelope}<background_task_id>child</background_task_id>\nlaunched`,
		]) {
			expect(read([agent({ output })], "tool")?.output).toBeNull();
		}
		expect(read([agent({ output: `${envelope}Conclusion` })], "tool")?.output).toBe("Conclusion");
		const long = "x".repeat(BACKGROUND_TASK_LIST_OUTPUT_PREVIEW_CHARS * 2);
		expect(read([agent({ output: long })], "tool")?.output).toHaveLength(
			BACKGROUND_TASK_LIST_OUTPUT_PREVIEW_CHARS,
		);
	});
});
