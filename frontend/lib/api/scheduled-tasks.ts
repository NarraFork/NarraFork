import type { Locale } from "@shared/i18n-locales";
import type {
	ScheduledTaskCleanupPolicy,
	ScheduledTaskCleanupResult,
} from "@shared/scheduled-task-cleanup";
import type { ScheduledRunStatus } from "@shared/scheduled-task-run";
import { request } from "./client";

/**
 * Rows saved before chapters were removed may still report `"chapter"`; the UI treats
 * anything other than `"standalone"` as a project task, as the server does.
 */
export type ScheduledTaskRunContext = "standalone" | "project";
export type ScheduledTaskNarratorMode = "new" | "reuse" | "existing";
export type ScheduledTaskLocale = Locale;
export type ScheduledTaskLastStatus = ScheduledRunStatus;

export interface ScheduledTask {
	id: string;
	name: string;
	enabled: boolean;
	cronExpr: string;
	timezone: string | null;
	prompt: string;
	systemPrompt: string | null;
	model: string | null;
	permissionMode: string;
	locale: ScheduledTaskLocale;
	runContext: ScheduledTaskRunContext;
	/** Execution device id; null means this server. */
	deviceId: string | null;
	cwd: string | null;
	projectId: string | null;
	narratorMode: ScheduledTaskNarratorMode;
	cleanupPolicy: ScheduledTaskCleanupPolicy;
	reuseNarratorId: string | null;
	createdBy: string | null;
	lastRunAt: string | null;
	nextRunAt: string | null;
	/** How many more times it comes due; null: no limit, 0: ended. */
	runsLeft: number | null;
	/** Last day it may come due, `YYYY-MM-DD` in its time zone. */
	endsOn: string | null;
	lastNarratorId: string | null;
	lastStatus: ScheduledTaskLastStatus | null;
	lastError: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface ScheduledTaskRun {
	id: string;
	taskId: string;
	narratorId: string | null;
	status: ScheduledTaskLastStatus;
	error: string | null;
	/** What the session handed back. */
	result: string | null;
	runContext: ScheduledTaskRunContext;
	manual: boolean;
	startedAt: string | null;
	finishedAt: string | null;
	durationMs: number | null;
	createdAt: string;
}

export interface ScheduledTaskRunsPage {
	runs: ScheduledTaskRun[];
	nextCursor: string | null;
}

export interface ScheduledTaskInput {
	name: string;
	cronExpr: string;
	timezone?: string | null;
	prompt: string;
	systemPrompt?: string | null;
	model?: string | null;
	permissionMode?: string;
	locale?: ScheduledTaskLocale;
	runContext?: ScheduledTaskRunContext;
	/** Execution device id; null/omitted = this server. Remote device ⇒ `cwd` is required. */
	deviceId?: string | null;
	cwd?: string | null;
	projectId?: string | null;
	narratorMode?: ScheduledTaskNarratorMode;
	/** The chosen session, for `existing`. */
	narratorId?: string;
	runsLeft?: number | null;
	endsOn?: string | null;
	cleanupPolicy?: ScheduledTaskCleanupPolicy;
	enabled?: boolean;
}

export const scheduledTasksApi = {
	listScheduledTasks: () => request<ScheduledTask[]>("/scheduled-tasks"),
	getScheduledTask: (id: string) =>
		request<ScheduledTask>(`/scheduled-tasks/${encodeURIComponent(id)}`),
	listScheduledTaskRuns: (id: string, opts?: { limit?: number; cursor?: string | null }) => {
		const params = new URLSearchParams();
		if (opts?.limit != null) params.set("limit", String(opts.limit));
		if (opts?.cursor) params.set("cursor", opts.cursor);
		const qs = params.toString();
		return request<ScheduledTaskRunsPage>(
			`/scheduled-tasks/${encodeURIComponent(id)}/runs${qs ? `?${qs}` : ""}`,
		);
	},
	createScheduledTask: (data: ScheduledTaskInput) =>
		request<ScheduledTask>("/scheduled-tasks", {
			method: "POST",
			body: JSON.stringify(data),
		}),
	updateScheduledTask: (id: string, data: Partial<ScheduledTaskInput>) =>
		request<ScheduledTask>(`/scheduled-tasks/${encodeURIComponent(id)}`, {
			method: "PUT",
			body: JSON.stringify(data),
		}),
	toggleScheduledTask: (id: string, enabled: boolean) =>
		request<ScheduledTask>(`/scheduled-tasks/${encodeURIComponent(id)}/toggle`, {
			method: "POST",
			body: JSON.stringify({ enabled }),
		}),
	runScheduledTask: (id: string) =>
		request<ScheduledTask>(`/scheduled-tasks/${encodeURIComponent(id)}/run`, {
			method: "POST",
		}),
	cleanupScheduledTask: (id: string) =>
		request<ScheduledTaskCleanupResult>(`/scheduled-tasks/${encodeURIComponent(id)}/cleanup`, {
			method: "POST",
		}),
	deleteScheduledTask: (id: string) =>
		request<{ ok: boolean }>(`/scheduled-tasks/${encodeURIComponent(id)}`, {
			method: "DELETE",
		}),
};
