import { outlinePlanSubmissionOf } from "@shared/outline-plan-submission";
import { createContext, useContext, useLayoutEffect } from "react";
import type { PendingPermission } from "../narrator-panel-types";

/** Only discrete layout inputs cross into transcript state, never the draft or DOM geometry. */
export interface PlanFormLayout {
	planEditRows: number; // 0 outside the editor
	planEdited: boolean; // the badge and reset action after editing
	feedbackRows: number; // 0 uses the translated placeholder
	hasFeedback: boolean;
}

export const PlanFormLayoutContext = createContext<{
	rows: (value: string, editor: boolean) => number;
	report: (requestId: string, layout: PlanFormLayout) => void;
} | null>(null);

function useLayoutInputs(
	requestId: string | undefined,
	feedback: string,
	plan: string | null,
	planEdited: boolean,
) {
	const host = useContext(PlanFormLayoutContext);
	const planEditRows = host && requestId && plan !== null ? host.rows(plan, true) : 0;
	const feedbackRows = host && requestId && feedback ? host.rows(feedback, false) : 0;
	const hasFeedback = !!host && !!requestId && !!feedback.trim();
	useLayoutEffect(() => {
		if (host && requestId)
			host.report(requestId, { planEditRows, planEdited, feedbackRows, hasFeedback });
	}, [host, requestId, planEditRows, planEdited, feedbackRows, hasFeedback]);
}

export function usePlanFormLayout(
	permission: PendingPermission,
	{
		editing,
		planEdited,
		plan,
		feedback,
	}: {
		editing: boolean;
		planEdited: boolean;
		plan: string;
		feedback: string;
	},
) {
	const filePlan =
		permission.toolName === "ExitPlanMode" && !outlinePlanSubmissionOf(permission.inputJson);
	useLayoutInputs(
		filePlan ? permission.id : undefined,
		feedback,
		editing ? plan : null,
		!editing && planEdited,
	);
}

/** OutlinePlanApproval owns its own feedback, not the surrounding InlinePermission. */
export function usePlanFeedbackLayout(permission: PendingPermission, feedback: string) {
	useLayoutInputs(permission.id, feedback, null, false);
}
