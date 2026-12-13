import { providerWaitKind } from "@shared/agent-protocol/quota-exhausted";
import type { ApiRequestDiagnostics } from "../../lib/agent/types";
import { logger } from "../../lib/logger";
import type { Locale } from "../../lib/prompt-i18n";
import { broadcastToNarrator } from "../../websocket/narrator-ws";
import { backgroundTaskService } from "../background-task-service";
import { deliverInjection } from "../narrator-injection";

/** Grace window before waking a parent narrator for a mid-run subagent outage. */
export const SUBAGENT_MODEL_UNAVAILABLE_PARENT_NOTIFY_DELAY_MS = 30_000;

export interface SubagentModelUnavailableWaitInfo {
	parentNarratorId: string;
	subagentNarratorId: string;
	subagentTitle?: string | null;
	model: string;
	message: string;
	nugModelId?: string;
	waitKind?: "credentials" | "quota" | "capacity" | "rate_limit";
	quotaProvider?: "kimi" | "opencode";
	quotaBucket?: string;
	resumeAt?: number;
	diagnostics?: ApiRequestDiagnostics;
	/**
	 * True when the subagent has not yet completed any model turn in this run.
	 * Startup unavailability notifies immediately so the parent does not sit idle
	 * waiting on a newly spawned child that never made progress.
	 */
	isInitialAttempt: boolean;
	userId?: string | null;
	locale: Locale;
}

export interface SubagentModelUnavailableNotifyDeps {
	broadcast: typeof broadcastToNarrator;
	notifyDerivedStatusChanged: (parentNarratorId: string, subagentNarratorId: string) => void;
	deliverParentInjection: typeof deliverInjection;
	now: () => number;
	setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
	clearTimer: (id: ReturnType<typeof setTimeout>) => void;
	delayMs: number;
}

const defaultDeps: SubagentModelUnavailableNotifyDeps = {
	broadcast: broadcastToNarrator,
	notifyDerivedStatusChanged: (parentId, subagentId) =>
		backgroundTaskService.notifyDerivedStatusChanged(parentId, subagentId),
	deliverParentInjection: deliverInjection,
	now: () => Date.now(),
	setTimer: (fn, ms) => {
		const timer = setTimeout(fn, ms);
		timer.unref?.();
		return timer;
	},
	clearTimer: (id) => clearTimeout(id),
	delayMs: SUBAGENT_MODEL_UNAVAILABLE_PARENT_NOTIFY_DELAY_MS,
};

export function formatSubagentModelUnavailableParentNotice(
	info: Pick<
		SubagentModelUnavailableWaitInfo,
		"subagentNarratorId" | "subagentTitle" | "model" | "waitKind" | "resumeAt" | "locale"
	>,
): string {
	const label = info.subagentTitle?.trim()
		? `${info.subagentTitle.trim()} (${info.subagentNarratorId})`
		: info.subagentNarratorId;
	const waitKind = providerWaitKind(info);
	if (info.locale === "zh-CN") {
		const reason =
			waitKind === "quota"
				? "配额已耗尽"
				: waitKind === "capacity"
					? "上游容量不足"
					: waitKind === "rate_limit"
						? "触发速率限制"
						: "模型暂时不可用（无可用凭据）";
		const resumeNote =
			typeof info.resumeAt === "number"
				? `，预计恢复时间 ${new Date(info.resumeAt).toISOString()}`
				: "";
		return (
			`[子代理阻塞通知] 子代理 ${label} 因模型 ${info.model} ${reason}${resumeNote}，目前处于等待恢复状态。` +
			`你可以使用 Send({ id: "${info.subagentNarratorId}", model: "<可用模型>", message: "..." }) 立即将其切换到可用模型继续执行，或使用 Stop 停止该子代理。`
		);
	}
	const reason =
		waitKind === "quota"
			? "quota is exhausted"
			: waitKind === "capacity"
				? "upstream capacity is temporarily unavailable"
				: waitKind === "rate_limit"
					? "it hit a rate limit"
					: "it is temporarily unavailable (no available credentials)";
	const resumeNote =
		typeof info.resumeAt === "number"
			? ` (expected retry around ${new Date(info.resumeAt).toISOString()})`
			: "";
	return (
		`[Subagent blocked] Subagent ${label} is waiting because model ${info.model} ${reason}${resumeNote}. ` +
		`Use Send({ id: "${info.subagentNarratorId}", model: "<available-model>", message: "..." }) to switch it to an available model immediately, or Stop to cancel it.`
	);
}

export interface SubagentModelUnavailableWaitHandle {
	/** Call when the wait ends because the model recovered or was switched. */
	onRecovered(): void;
	/** Always call in `finally` to cancel any pending grace timer. */
	onEnded(): void;
}

/**
 * Notify a subagent's parent narrator (WS UI events immediately + debounced
 * parent injection with `wakeIfIdle`) while the subagent is suspended waiting
 * for an unavailable model.
 */
export function startSubagentModelUnavailableNotification(
	info: SubagentModelUnavailableWaitInfo,
	options: {
		isStillWaiting: () => boolean;
		notifiedKeys: Set<string>;
		deps?: Partial<SubagentModelUnavailableNotifyDeps>;
	},
): SubagentModelUnavailableWaitHandle {
	const deps: SubagentModelUnavailableNotifyDeps = { ...defaultDeps, ...options.deps };
	const waitKind = providerWaitKind(info);
	const waitingSubstatus = waitKind === "quota" ? "quota_exhausted" : "model_unavailable";
	const dedupeKey = `${info.subagentNarratorId}:${info.model}`;

	deps.broadcast(info.parentNarratorId, {
		type: "subagent_model_unavailable_waiting",
		narratorId: info.parentNarratorId,
		subagentNarratorId: info.subagentNarratorId,
		message: info.message,
		model: info.model,
		nugModelId: info.nugModelId,
		waitKind: info.waitKind,
		quotaProvider: info.quotaProvider,
		quotaBucket: info.quotaBucket,
		resumeAt: info.resumeAt,
		diagnostics: info.diagnostics,
	});
	deps.broadcast(info.parentNarratorId, {
		type: "subagent_status_changed",
		narratorId: info.parentNarratorId,
		subagentNarratorId: info.subagentNarratorId,
		status: "waiting",
		substatus: [waitingSubstatus],
	});
	deps.notifyDerivedStatusChanged(info.parentNarratorId, info.subagentNarratorId);

	let timer: ReturnType<typeof setTimeout> | null = null;
	let ended = false;

	const remainingMs =
		typeof info.resumeAt === "number" ? info.resumeAt - deps.now() : Number.POSITIVE_INFINITY;
	const shouldNotifyParent = !options.notifiedKeys.has(dedupeKey) && remainingMs > deps.delayMs;

	if (shouldNotifyParent) {
		const notifyDelayMs =
			info.isInitialAttempt && (waitKind === "credentials" || typeof info.resumeAt !== "number")
				? 0
				: deps.delayMs;
		const dispatchParentNotice = () => {
			timer = null;
			if (ended || !options.isStillWaiting() || options.notifiedKeys.has(dedupeKey)) return;
			options.notifiedKeys.add(dedupeKey);
			const content = formatSubagentModelUnavailableParentNotice(info);
			void deps
				.deliverParentInjection(info.parentNarratorId, {
					content,
					source: "subagent_model_unavailable",
					body: { kind: "prose", text: content },
					schedule: "wakeIfIdle",
					createdBy: info.userId ?? null,
					...(info.userId ? { executionPrincipal: { version: 1, userId: info.userId } } : {}),
				})
				.catch((error: unknown) => {
					logger.warn("Failed to notify parent narrator of subagent model unavailability", {
						parentNarratorId: info.parentNarratorId,
						subagentNarratorId: info.subagentNarratorId,
						model: info.model,
						error: String(error),
					});
				});
		};
		if (notifyDelayMs <= 0) {
			dispatchParentNotice();
		} else {
			timer = deps.setTimer(dispatchParentNotice, notifyDelayMs);
		}
	}

	const cancelTimer = () => {
		if (timer !== null) {
			deps.clearTimer(timer);
			timer = null;
		}
	};

	return {
		onRecovered() {
			ended = true;
			cancelTimer();
			options.notifiedKeys.delete(dedupeKey);
			deps.broadcast(info.parentNarratorId, {
				type: "subagent_model_unavailable_recovered",
				narratorId: info.parentNarratorId,
				subagentNarratorId: info.subagentNarratorId,
				model: info.model,
				nugModelId: info.nugModelId,
				waitKind: info.waitKind,
				quotaProvider: info.quotaProvider,
			});
			deps.broadcast(info.parentNarratorId, {
				type: "subagent_status_changed",
				narratorId: info.parentNarratorId,
				subagentNarratorId: info.subagentNarratorId,
				status: "working",
				substatus: [],
			});
			deps.notifyDerivedStatusChanged(info.parentNarratorId, info.subagentNarratorId);
		},
		onEnded() {
			ended = true;
			cancelTimer();
		},
	};
}
