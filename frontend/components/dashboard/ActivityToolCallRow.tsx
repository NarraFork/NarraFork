import { useTranslation } from "react-i18next";
import { type ActivityToolRowLabels, ActivityToolRowView } from "./ActivityToolRowView";
import type { ActivityToolRow } from "./dashboard-activity";

export function ActivityToolCallRow({ tool }: { tool: ActivityToolRow }) {
	const { t } = useTranslation("narrator");
	return (
		<ActivityToolRowView
			tool={tool}
			labels={{
				shimmer: t("traceRowState", { returnObjects: true }) as ActivityToolRowLabels["shimmer"],
				mark: {
					...(t("traceRowMark", { returnObjects: true }) as ActivityToolRowLabels["mark"]),
					reflecting: t("status_reflecting"),
				},
			}}
		/>
	);
}
