import { describe, expect, test } from "bun:test";
import { isPreferOpenTool, prefersOpenToolCategory } from "./prefer-open-tool";

describe("prefer-open-tool", () => {
	test("compact policy folds answered questions and finished plans, not async acknowledgements", () => {
		const policy = { compactAuxiliaryContent: true };
		expect(isPreferOpenTool({ toolName: "AskUserQuestion", status: "running" }, policy)).toBe(true);
		expect(
			isPreferOpenTool(
				{
					toolName: "AskUserQuestion",
					status: "success",
					inputJson: { answers: { topic: "yes" } },
				},
				policy,
			),
		).toBe(false);
		expect(
			isPreferOpenTool(
				{ toolName: "AskUserQuestion", status: "success", inputJson: { async: true } },
				policy,
			),
		).toBe(true);
		expect(
			isPreferOpenTool(
				{
					toolName: "AskUserQuestion",
					status: "success",
					inputJson: { async: true, answers: { topic: "yes" } },
				},
				policy,
			),
		).toBe(false);
		expect(isPreferOpenTool({ toolName: "ExitPlanMode", status: "success" }, policy)).toBe(false);
		expect(isPreferOpenTool({ toolName: "ExitPlanMode", status: "pending" }, policy)).toBe(true);
		expect(isPreferOpenTool({ toolName: "ExitPlanMode", status: "success" })).toBe(true);
	});

	test("a question that failed or was stopped folds, whatever its arguments look like", () => {
		for (const status of ["error", "failed", "denied", "cancelled", "interrupted"])
			for (const inputJson of [{ async: true }, { _truncated: true }, { questions: [] }])
				expect(
					isPreferOpenTool(
						{ toolName: "AskUserQuestion", status, inputJson },
						{ compactAuxiliaryContent: true },
					),
				).toBe(false);
	});

	test("an acknowledgement delivered before its full arguments keeps an addressable card", () => {
		for (const inputJson of [{ _streamingChars: 10 }, { _truncated: true }, {}, undefined]) {
			expect(
				isPreferOpenTool(
					{ toolName: "AskUserQuestion", status: "success", inputJson },
					{ compactAuxiliaryContent: true },
				),
			).toBe(true);
		}
		expect(
			isPreferOpenTool(
				{ toolName: "AskUserQuestion", status: "success", inputJson: { withdraw: ["id"] } },
				{ compactAuxiliaryContent: true },
			),
		).toBe(false);
	});

	test("inbox status never changes the persisted question's preferred fold", () => {
		const tool = { toolName: "AskUserQuestion", status: "success", inputJson: { async: true } };
		for (const questionStatus of [
			"open",
			"answered",
			"dismissed",
			"withdrawn",
			"resolved",
			"unknown",
			undefined,
		]) {
			expect(isPreferOpenTool(tool, { compactAuxiliaryContent: true, questionStatus })).toBe(true);
			expect(
				isPreferOpenTool(
					{ ...tool, inputJson: { async: true, answers: { choice: "A" } } },
					{ compactAuxiliaryContent: true, questionStatus },
				),
			).toBe(false);
			expect(isPreferOpenTool(tool, { compactAuxiliaryContent: false, questionStatus })).toBe(true);
		}
	});

	test("compact GenUI keeps actual UI and live forms but folds inspection/status receipts", () => {
		for (const action of ["render", "show", "inspect", "kit_status", "create", "kit_build"]) {
			expect(
				isPreferOpenTool(
					{ toolName: "GenUI", status: "success", inputJson: { action } },
					{ compactAuxiliaryContent: true },
				),
			).toBe(action === "render" || action === "show");
			expect(
				isPreferOpenTool({ toolName: "GenUI", status: "success", inputJson: { action } }),
			).toBe(true);
		}
		expect(
			isPreferOpenTool(
				{ toolName: "GenUI", status: "running", inputJson: { action: "render", wait: true } },
				{ compactAuxiliaryContent: true },
			),
		).toBe(true);
		expect(
			isPreferOpenTool(
				{ toolName: "GenUI", status: "running", inputJson: { action: "kit_build" } },
				{ compactAuxiliaryContent: true },
			),
		).toBe(true);
	});

	test("GenUI requests survive both grouping modes; failed calls are not operational cards", () => {
		for (const compactAuxiliaryContent of [true, false]) {
			const policy = { compactAuxiliaryContent };
			const request = { toolName: "GenUI", inputJson: { action: "request" } };
			expect(isPreferOpenTool({ ...request, status: "success" }, policy)).toBe(true);
			for (const status of ["fail", "error", "failed", "denied", "cancelled", "timeout"]) {
				expect(isPreferOpenTool({ ...request, status }, policy)).toBe(false);
				expect(isPreferOpenTool({ toolName: "GenUI", status }, policy)).toBe(false);
			}
		}
	});

	test("completed GenUI calls still expose pending kit confirmation in persisted result metadata", () => {
		expect(
			isPreferOpenTool(
				{
					toolName: "GenUI",
					status: "success",
					inputJson: { action: "kit_build" },
					outputJson: {
						_metadata: {
							genUiKit: {
								state: "unbuilt",
								request: { id: "request", kind: "build", state: "pending" },
							},
						},
					},
				},
				{ compactAuxiliaryContent: true },
			),
		).toBe(true);
	});

	test("AskUserQuestion and ExitPlanMode are prefer-open", () => {
		expect(isPreferOpenTool({ toolName: "AskUserQuestion" })).toBe(true);
		expect(isPreferOpenTool({ toolName: "ExitPlanMode" })).toBe(true);
		expect(prefersOpenToolCategory("ask")).toBe(true);
	});

	test("only active Await question calls prefer an open answer surface", () => {
		for (const status of ["running", "executing", "success", "fail", "cancelled", undefined]) {
			for (const type of ["question", "agent", "bash", "transfer"]) {
				expect(isPreferOpenTool({ toolName: "Await", status, inputJson: { type, id: "q1" } })).toBe(
					type === "question" && (status === "running" || status === "executing"),
				);
			}
		}
		expect(isPreferOpenTool({ toolName: "Await", status: "running" })).toBe(false);
	});

	test("Outline Ask prefers only question-creating calls", () => {
		expect(
			isPreferOpenTool({ toolName: "Ask", inputJson: { questions: [{ question: "Why?" }] } }),
		).toBe(true);
		for (const inputJson of [
			undefined,
			{},
			{ questions: [] },
			{ withdraw: ["Q1"] },
			{ answered: [{ question: "Q1", answer: "yes" }] },
			{ questions: [{ question: "Why?" }], withdraw: ["Q1"] },
		]) {
			expect(isPreferOpenTool({ toolName: "Ask", inputJson })).toBe(false);
		}
		expect(prefersOpenToolCategory("outline")).toBe(false);
	});

	test("EnterPlanMode and ordinary tools are not", () => {
		// Category "plan" covers both plan-mode tools; only ExitPlanMode is prefer-open
		// by NAME so a short EnterPlanMode call does not inherit the plan-body default.
		expect(isPreferOpenTool({ toolName: "EnterPlanMode" })).toBe(false);
		expect(isPreferOpenTool({ toolName: "Bash" })).toBe(false);
		expect(isPreferOpenTool({ toolName: "Read" })).toBe(false);
		expect(prefersOpenToolCategory("plan")).toBe(false);
		expect(prefersOpenToolCategory("bash")).toBe(false);
		expect(prefersOpenToolCategory(undefined)).toBe(false);
	});
});
