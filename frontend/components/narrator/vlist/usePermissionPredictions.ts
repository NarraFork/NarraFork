import { getTypographyRevision } from "@shared/pretext-layout/typography";
import { useMemo } from "react";
import type { PendingPermission } from "../narrator-panel-types";
import type { InlinePermissionData } from "./measure/measure-permission";
import {
	type PermissionPredictionContext,
	predictInlinePermission,
} from "./vlist-permission-prediction";

/** A new prediction resolver triggers the document's ordinary anchored rebuild. */
export function usePermissionPredictions(
	pending: readonly PendingPermission[] | undefined,
	innerWidth: number,
	labels: Omit<PermissionPredictionContext, "innerWidth" | "canDecide">,
) {
	// Recycled forms restore their drafts inside the measured fields. Never feed
	// editor state back into the document as a second layout pass.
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
				...labels,
			});
			if (width === innerWidth) byId.set(permission.id, prediction);
			return prediction;
		};
	}, [pending, innerWidth, labels]);
	return { predict };
}
