/**
 * Tells a person how a run of their scheduled task ended.
 *
 * Every end goes to the notification center, one group per task. DingTalk and Feishu, where the
 * person turned them on, hear only what needs a look: no result, an error, or a paused task.
 */
import { type ScheduledRunStatus } from "@shared/scheduled-task-run";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { scheduledTaskRuns, scheduledTasks, users } from "../db/schema";
import { readQuery } from "../db/worker-read";
import type { NarraForkEvent } from "../lib/event-bus";
import type { Locale } from "../lib/prompt-i18n";
import { recordNotifications } from "./notification-center-service";
import { sendAutomaticAlert } from "./notification-service";

export type ScheduledRunEndedEvent = Extract<NarraForkEvent, { type: "scheduled_task:run_ended" }>;

/** A task without a creator belongs to the admins. */
const ADMINS_MAX = 20;
const ALERT_CHARS = 300;

const STATUS_TEXT: Partial<Record<ScheduledRunStatus, { zh: string; en: string }>> = {
	delivered: { zh: "已交付：", en: "Delivered: " },
	undelivered: { zh: "没有交付：", en: "Not delivered: " },
	failed: { zh: "失败：", en: "Failed: " },
};

/** One line on the end: the status first, then the result or the reason. */
export function scheduledRunNotice(
	run: { status: ScheduledRunStatus; result: string | null; error: string | null },
	/** Why the task was turned off, when it was. */
	pausedBecause: string | null,
	locale: Locale,
): string {
	if (pausedBecause !== null) return pausedBecause;
	const label = STATUS_TEXT[run.status];
	return (
		(label ? (locale === "zh-CN" ? label.zh : label.en) : "") + (run.result ?? run.error ?? "")
	).trim();
}

export async function notifyScheduledRunEnded(event: ScheduledRunEndedEvent): Promise<void> {
	const [row] = await readQuery(
		db
			.select({
				name: scheduledTasks.name,
				locale: scheduledTasks.locale,
				createdBy: scheduledTasks.createdBy,
				lastError: scheduledTasks.lastError,
				status: scheduledTaskRuns.status,
				result: scheduledTaskRuns.result,
				error: scheduledTaskRuns.error,
			})
			.from(scheduledTaskRuns)
			.innerJoin(scheduledTasks, eq(scheduledTasks.id, scheduledTaskRuns.taskId))
			.where(eq(scheduledTaskRuns.id, event.runId))
			.limit(1),
		{ executionPolicy: "worker-required" },
	);
	if (!row) return;
	const userIds = row.createdBy
		? [row.createdBy]
		: (
				await readQuery(
					db.select({ id: users.id }).from(users).where(eq(users.role, "admin")).limit(ADMINS_MAX),
					{ executionPolicy: "worker-required" },
				)
			).map((admin) => admin.id);
	const notice = scheduledRunNotice(row, event.paused ? row.lastError : null, row.locale as Locale);
	await recordNotifications(
		userIds.map((userId) => ({
			userId,
			kind: "scheduled_run" as const,
			// A run may end twice: a late receipt follows "not delivered".
			sourceKey: `${event.runId}:${row.status}`,
			title: row.name,
			preview: notice,
			link: { type: "scheduled_task" as const, taskId: event.taskId },
		})),
	);
	if (row.status === "delivered" && !event.paused) return;
	await sendAutomaticAlert(userIds, {
		title: row.name,
		message: `**${row.name}**\n\n${Array.from(notice).slice(0, ALERT_CHARS).join("")}`,
	});
}
