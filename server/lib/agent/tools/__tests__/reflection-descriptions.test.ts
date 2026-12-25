import { describe, expect, test } from "bun:test";
import { dangerCancelTool, dangerConfirmTool } from "../danger-reflection";
import {
	exitPlanConfirmAndCompactTool,
	exitPlanConfirmTool,
	exitPlanReviseTool,
	planReviewTool,
} from "../exit-plan-reflection";
import { REFLECTION_ONLY_TOOL_AVAILABILITY } from "../reflection-description";
import { taskReflectConfirmTool, taskReflectReviseTool } from "../task-reflection";

const reflectionTools = [
	dangerConfirmTool,
	dangerCancelTool,
	exitPlanConfirmTool,
	exitPlanConfirmAndCompactTool,
	exitPlanReviseTool,
	planReviewTool,
	taskReflectConfirmTool,
	taskReflectReviseTool,
];

describe("reflection-only tool descriptions", () => {
	test("say when these tools are callable", () => {
		for (const tool of reflectionTools) {
			expect(tool.reflectionOnly).toBe(true);
			expect(tool.description).toContain(REFLECTION_ONLY_TOOL_AVAILABILITY);
			expect(tool.description).toContain("An ordinary turn rejects it");
		}
	});

	test("name the review each decision belongs to", () => {
		for (const tool of [dangerConfirmTool, dangerCancelTool])
			expect(tool.description).toStartWith("Danger review:");
		for (const tool of [
			exitPlanConfirmTool,
			exitPlanConfirmAndCompactTool,
			exitPlanReviseTool,
			planReviewTool,
		])
			expect(tool.description).toStartWith("Plan review");
		for (const tool of [taskReflectConfirmTool, taskReflectReviseTool])
			expect(tool.description).toStartWith("Task review:");
	});
});
