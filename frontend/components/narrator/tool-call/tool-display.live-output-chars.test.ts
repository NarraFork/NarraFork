/** Stop/Watch receipts, historical Agent/Await summaries, and target identity. */
import { describe, expect, it } from "bun:test";
import { classifyToolDetail } from "@shared/pretext-layout/tool-detail";
import { getCategory, getCategoryColor, getSummary, isRunningForegroundBash } from "./tool-display";

describe("Stop display and legacy cancellation history", () => {
	it("displays Stop type and target, without treating it as a launched agent or Bash", () => {
		expect(getCategory("Stop")).toBe("stop");
		expect(getCategoryColor("stop")).toBe("orange");
		for (const type of ["bash", "agent"]) {
			const input = { type, id: "owned-task" };
			expect(getSummary("Stop", input)).toBe(`${type}: owned-task`);
			expect(isRunningForegroundBash("Stop", input, "running")).toBe(false);
			expect(
				classifyToolDetail({
					toolUseId: "stop-display-test",
					toolName: "Stop",
					category: "stop",
					status: "completed",
					inputJson: input,
					outputJson: "Task cancelled",
				}),
			).toBeDefined();
		}
	});

	it("retains summaries and details for historical Bash/Agent stop cards", () => {
		for (const toolName of ["Bash", "Agent"]) {
			const input = { stop: "old-task" };
			expect(getSummary(toolName, input)).toBe("Stop: old-task");
			expect(
				classifyToolDetail({
					toolUseId: "stop-display-test",
					toolName,
					category: getCategory(toolName),
					status: "completed",
					inputJson: input,
					outputJson: "Task cancelled",
				}),
			).toBeDefined();
		}
	});
});

describe("Watch registration summary", () => {
	it("uses a distinct category and never presents a returned observation as live output", () => {
		expect(getCategory("Watch")).toBe("watch");
		const summary = getSummary(
			"Watch",
			{ type: "agent", id: "worker", timeout: 600000 },
			{ status: "watching", _streamingOutput: "999" },
			{ watchRegistered: "已登记观察" },
		);
		expect(summary).toBe("agent: worker · 已登记观察");
		expect(summary).not.toContain("999");
		expect(summary).not.toContain("600000");
	});
});

it("does not treat a legacy child output count as the Agent launch result", () => {
	const input = { subagent_type: "explore", description: "survey auth flow" };
	expect(getSummary("Agent", input, { _streamingOutput: "1240" })).toBe(
		"explore: survey auth flow",
	);
});

it("names an Agent call by its title, and an older call by its description", () => {
	expect(getSummary("Agent", { title: "Survey auth flow", task: "Read every route" })).toBe(
		"Survey auth flow",
	);
	expect(getSummary("Agent", { description: "Survey auth flow", task: "Read every route" })).toBe(
		"Survey auth flow",
	);
	expect(
		getSummary("Agent", { _streamingChars: 40, _streamingFields: { title: "Survey auth flow" } }),
	).toBe("Survey auth flow");
});

it("shows the template or target of a capability update", () => {
	expect(getSummary("Agent", { template: "frontend", task: "Check layout" })).toBe(
		"frontend: Check layout",
	);
	expect(getSummary("Agent", { update: "frontend", readOnly: true })).toBe("update: frontend");
});

it("ignores old child counters on an Await header", () => {
	expect(getSummary("Await", { type: "agent", id: "worker-1" }, { _streamingOutput: "512" })).toBe(
		"agent: worker-1",
	);
});

describe("Await header summary target naming", () => {
	const input = { type: "agent", id: "worker-1" };

	it("headlines the session title when the returned metadata carries one", () => {
		expect(
			getSummary("Await", input, {
				targetTitle: "SDK review 修复方案",
				targetLabel: "sdk-review",
			}),
		).toBe("agent: SDK review 修复方案");
	});

	it("prefers the live transport title while the wait is still running", () => {
		expect(getSummary("Await", input, { _awaitAgentTitle: "Plan story retirement" })).toBe(
			"agent: Plan story retirement",
		);
		// The persisted title wins once the tool has returned.
		expect(
			getSummary("Await", input, {
				targetTitle: "Final name",
				_awaitAgentTitle: "Live name",
			}),
		).toBe("agent: Final name");
	});

	it("falls back to the resolved alias, then the raw selector", () => {
		expect(getSummary("Await", input, { targetLabel: "sdk-review" })).toBe("agent: sdk-review");
		expect(getSummary("Await", input)).toBe("agent: worker-1");
	});
});
