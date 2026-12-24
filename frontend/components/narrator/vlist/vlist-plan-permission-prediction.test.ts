import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import commonZh from "../../../locales/zh-CN/common.json";
import narratorZh from "../../../locales/zh-CN/narrator.json";
import type { PendingPermission } from "../narrator-panel-types";
import { installCanvasStub } from "./measure/test-canvas-stub";
import {
	type PermissionPredictionContext,
	predictInlinePermission,
} from "./vlist-permission-prediction";

let dispose: () => void;
beforeAll(() => {
	dispose = installCanvasStub();
});
afterAll(() => dispose());

const pending: PendingPermission = {
	id: "plan",
	toolName: "ExitPlanMode",
	inputJson: { plan: "Read the issue" },
	planReflectionAvailable: true,
};
const zh = {
	execute: narratorZh.planExecute,
	compact: narratorZh.acceptAndResetContext,
	edit: narratorZh.planEdit,
	reflect: narratorZh.planReflect,
	deny: commonZh.deny,
	revise: narratorZh.planRevise,
};
function predict(
	innerWidth: number,
	context: Partial<PermissionPredictionContext> = {},
	permission: Partial<PendingPermission> = {},
) {
	return predictInlinePermission(
		{ ...pending, ...permission },
		{ innerWidth, canDecide: true, ...context },
	);
}

describe("ExitPlanMode approval footprint", () => {
	test("uses the readers' labels, not the plan body, at each width", () => {
		expect(predict(900).buttonRows).toBe(1);
		expect(predict(328).buttonRows).toBe(4);
		expect(predict(328, { plainPlanButtonLabels: zh }).buttonRows).toBe(2);
		expect(predict(328, {}, { inputJson: { plan: "a long plan\n".repeat(400) } })).toEqual(
			predict(328),
		);
	});

	test("offers edit only with a plan and reflection only with both runner and handler", () => {
		// Each button occupies its own line at this width.
		expect(predict(150).buttonRows).toBe(5);
		expect(predict(150, { hasPlanReflectHandler: false }).buttonRows).toBe(4);
		expect(predict(150, {}, { planReflectionAvailable: false }).buttonRows).toBe(4);
		expect(predict(150, { hasPlanReflectHandler: false }, { inputJson: {} }).buttonRows).toBe(3);
		expect(predict(150, { canDecide: false })).toMatchObject({ readOnly: true, buttonRows: 1 });
	});

	test("reserves the larger of Deny and Revise before any feedback is entered", () => {
		const long = "Send this plan back for revision";
		expect(predict(560, { plainPlanButtonLabels: zh }).buttonRows).toBe(1);
		for (const label of ["deny", "revise"]) {
			expect(predict(560, { plainPlanButtonLabels: { ...zh, [label]: long } }).buttonRows).toBe(2);
		}
	});

	test("wraps the reason at word boundaries and keeps the outline's own controls", () => {
		const reason = { decisionReason: "one two three four five six" };
		expect(predict(80, {}, reason).decisionReasonLines).toBe(3);
		expect(predict(500, {}, reason).decisionReasonLines).toBe(1);
		const outline = {
			...reason,
			inputJson: {
				plan: "- [ ] Plan",
				_planRoot: { blockId: "b", spaceId: "s", pageId: "p", address: "a", title: "P" },
				_planSummary: "Added a step",
			},
		};
		const result = predict(150, { planFeedbackPlaceholder: "Short" }, outline);
		expect(result).toMatchObject({ buttonRows: 3, feedbackRows: 1, outlinePlanSummaryRows: 2 });
		expect(result.hasDecisionReason).toBeFalsy();
	});
});
