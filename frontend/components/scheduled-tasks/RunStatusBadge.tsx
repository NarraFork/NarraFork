import { Badge } from "@mantine/core";
import type { ScheduledRunStatus } from "@shared/scheduled-task-run";
import { useTranslation } from "react-i18next";

const COLORS: Record<ScheduledRunStatus, string> = {
	running: "blue",
	delivered: "teal",
	undelivered: "orange",
	failed: "red",
	skipped: "yellow",
	success: "gray",
};

export function RunStatusBadge({ status }: { status: ScheduledRunStatus }) {
	const { t } = useTranslation("scheduledTasks");
	return (
		<Badge size="sm" variant="light" color={COLORS[status]} miw="max-content">
			{t(`last_${status}`)}
		</Badge>
	);
}
