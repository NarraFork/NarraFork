import { getTypographyRevision } from "@shared/pretext-layout/typography";
import { useEffect, useMemo, useState } from "react";
import type { PendingPermission } from "../narrator-panel-types";
import type { PlanFormLayout } from "../permission/plan-form-layout";
import type { InlinePermissionData } from "./measure/measure-permission";
import {
	estimatePlanTextareaRows,
	type PermissionPredictionContext,
	predictInlinePermission,
} from "./vlist-permission-prediction";

/** A new prediction resolver triggers the document's ordinary anchored rebuild. */
export function usePermissionPredictions(
	pending: readonly PendingPermission[] | undefined,
	innerWidth: number,
	labels: Omit<PermissionPredictionContext, "innerWidth" | "canDecide" | "planForm">,
) {
	const [plans, setPlans] = useState<ReadonlyMap<string, PlanFormLayout>>(() => new Map());
	// Keep the shape while the form is virtualized, but only for live requests.
	useEffect(() => {
		setPlans((current) => {
			if (!current.size) return current;
			const live = new Set(pending?.map((permission) => permission.id));
			const next = new Map(current);
			for (const id of current.keys()) if (!live.has(id)) next.delete(id);
			return next.size === current.size ? current : next;
		});
	}, [pending]);
	const planFormLayout = useMemo(
		() => ({
			rows: (value: string, editor: boolean) => estimatePlanTextareaRows(value, innerWidth, editor),
			report(id: string, layout: PlanFormLayout) {
				setPlans((current) => {
					const old = current.get(id);
					if (
						(old?.planEditRows ?? 0) === layout.planEditRows &&
						(old?.planEdited ?? false) === layout.planEdited &&
						(old?.feedbackRows ?? 0) === layout.feedbackRows &&
						(old?.hasFeedback ?? false) === layout.hasFeedback
					)
						return current;
					return new Map(current).set(id, layout);
				});
			},
		}),
		[innerWidth],
	);
	const predict = useMemo(() => {
		// The coordinator invalidates synchronously on a typography change, before
		// React can render the shell again. Validate the memo at the point of use.
		let revision = getTypographyRevision();
		const byId = new Map<string, InlinePermissionData>();
		return (permission: PendingPermission, width = innerWidth) => {
			if (revision !== getTypographyRevision()) {
				revision = getTypographyRevision();
				byId.clear();
			}
			const cached = width === innerWidth && byId.get(permission.id);
			if (cached) return cached;
			const prediction = predictInlinePermission(permission, {
				innerWidth: width,
				canDecide: true,
				planForm: plans.get(permission.id),
				...labels,
			});
			if (width === innerWidth) byId.set(permission.id, prediction);
			return prediction;
		};
	}, [pending, innerWidth, labels, plans]);
	return { planFormLayout, predict };
}
