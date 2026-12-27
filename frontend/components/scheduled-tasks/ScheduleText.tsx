import { isOnceSchedule } from "@shared/scheduled-task-limits";
import { useTranslation } from "react-i18next";
import type { ScheduledTask } from "../../lib/api";

/** When a task runs and when it stops by itself, on one line. */
export function ScheduleText({
	task,
}: {
	task: Pick<ScheduledTask, "cronExpr" | "timezone" | "runsLeft" | "endsOn">;
}) {
	const { t } = useTranslation("scheduledTasks");
	const once = isOnceSchedule(task.cronExpr);
	const when = once
		? t("onceAt", { time: task.cronExpr.replace("T", " ").replace(/:00$/, "") })
		: task.cronExpr;
	return [
		task.timezone ? `${when} (${task.timezone})` : when,
		!once && task.runsLeft ? t("runsLeft", { count: task.runsLeft }) : null,
		task.endsOn ? t("endsOn", { date: task.endsOn }) : null,
	]
		.filter(Boolean)
		.join(" · ");
}
