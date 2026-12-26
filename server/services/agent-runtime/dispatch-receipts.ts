/**
 * What happens to a dispatch (`Agent({ task })` / `Send({ task })`) whose recipient stops
 * without a receipt.
 *
 *  1. The recipient is about to end by itself: it is told once, and runs one more pass
 *     (`remindOfOpenDispatches`).
 *  2. Its run ends and the receipt is still missing, or it failed, timed out or was stopped:
 *     the assigner is told once (`reportUndeliveredDispatches`), so it does not wait forever.
 *
 * Neither closes the dispatch: a later receipt is still accepted. A session that is itself
 * waiting (for its own dispatches, background work, a person's answer or queued input) is left
 * alone; whatever it waits for wakes it, and its next end is judged again.
 *
 * Both are ordinary `task_notice` rows in the recipient's inbox, which gives them the existing
 * delivery, wake rules and restart recovery. The row's dedupe key is the only record that a
 * dispatch was handled, so there is nothing to scan at startup.
 *
 * A run of a scheduled task is a dispatch too (`scheduled-task-runs.ts`). Its assigner is a
 * person, so 2. ends the run in its own record instead of writing to a session.
 */
import type { AgentDispatchNoticeSource } from "@shared/agent-message-tasks";
import { type AgentStepProgress, agentStepProgress } from "@shared/agent-steps";
import { logger } from "../../lib/logger";
import { isPlanModeTrait } from "../../lib/narrator-utils";
import type { Locale } from "../../lib/prompt-i18n";
import { readAgentSteps } from "../agent-steps";
import { communicationRead } from "../narrator-communication/reader";
import {
	type OpenScheduledRun,
	openScheduledRuns,
	settleScheduledRun,
} from "../scheduled-task-runs";
import { flushInboxPublicationBarrier, runtimeInbox, wakeInboxIfEligible } from "./inbox";
import type { MailboxInput } from "./mailbox-types";
import { hasPendingSessionWake } from "./pending-wake";
import { getRuntimeQueuePort } from "./runtime-queue-port";

/** Older dispatches are history: nobody is waiting for them any more. */
const DISPATCH_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const DISPATCHES_PER_END = 10;
const PREVIEW_CHARS = 180;
const TITLE_CHARS = 80;
const FAILURE_CHARS = 300;

const REMINDER_KEY = "dispatch-reminder:";
const UNDELIVERED_KEY = "dispatch-undelivered:";
/** A stop by a person is told apart: it must not use up the notice a later run may owe. */
const STOPPED_KEY = "dispatch-stopped:";

export type DispatchRunEnd = "ended" | "error" | "timeout" | "stopped";

/** Metadata of the inbox row; `eventKind` keeps the generic wake rules working. */
export interface DispatchNoticeMetadata {
	eventKind: "dispatch_notice";
	dispatchSource: AgentDispatchNoticeSource;
	/** Read on the assigner's next run, never a reason to start one. */
	passive?: true;
}

interface OpenDispatch {
	id: string;
	senderId: string;
	recipientTitle: string;
	preview: string;
}

const since = () => new Date(Date.now() - DISPATCH_WINDOW_MS).toISOString();

const notified = (narratorColumn: string) =>
	`EXISTS (SELECT 1 FROM narrator_buffered_messages m WHERE m.narrator_id = ${narratorColumn} AND m.dedupe_key = ? || t.source_inbox_id)`;

/** Open dispatches this session received, on the partial open index. */
async function openReceived(
	narratorId: string,
	filter: string,
	params: string[],
): Promise<OpenDispatch[]> {
	const rows = await communicationRead(
		`SELECT t.source_inbox_id, t.sender_id, r.title, substr(t.text, 1, ?) AS preview
		FROM agent_message_tasks t
		JOIN narrators r ON r.id = t.recipient_id
		JOIN narrators s ON s.id = t.sender_id
		WHERE t.recipient_id = ? AND t.receipt_inbox_id IS NULL AND t.created_at >= ?
		AND s.status <> 'archived' AND ${filter}
		ORDER BY t.created_at DESC, t.source_inbox_id DESC LIMIT ?`,
		[PREVIEW_CHARS + 1, narratorId, since(), ...params, DISPATCHES_PER_END],
	);
	return rows.map((row) => {
		const chars = Array.from(String(row.preview));
		return {
			id: String(row.source_inbox_id),
			senderId: String(row.sender_id),
			recipientTitle: Array.from(String(row.title ?? ""))
				.slice(0, TITLE_CHARS)
				.join(""),
			preview:
				chars.length > PREVIEW_CHARS
					? `${chars.slice(0, PREVIEW_CHARS).join("")}…`
					: chars.join(""),
		};
	});
}

/**
 * Whether a dispatch this session gave out may still come back (nobody said it will not).
 * The order picks the partial open index; without it SQLite walks every open dispatch.
 */
export async function awaitsOwnDispatch(narratorId: string): Promise<boolean> {
	const rows = await communicationRead(
		`SELECT 1 AS hit FROM agent_message_tasks t JOIN narrators r ON r.id = t.recipient_id
		WHERE t.sender_id = ? AND t.receipt_inbox_id IS NULL AND t.created_at >= ?
		AND r.status <> 'archived' AND NOT ${notified("t.sender_id")} AND NOT ${notified("t.sender_id")}
		ORDER BY t.created_at DESC, t.source_inbox_id DESC LIMIT 1`,
		[narratorId, since(), UNDELIVERED_KEY, STOPPED_KEY],
	);
	return rows.length > 0;
}

async function isWaiting(narratorId: string): Promise<boolean> {
	return (await hasPendingSessionWake(narratorId)) || (await awaitsOwnDispatch(narratorId));
}

/** True only for a first acceptance; a duplicate was already handled. */
async function enqueueNotice(
	narratorId: string,
	sourceKey: string,
	text: string,
	metadata: DispatchNoticeMetadata,
): Promise<boolean> {
	const input: MailboxInput = {
		kind: "task_notice",
		// A quota bucket, not the producer: startup retires leftover "agent" rows.
		noticeKind: "bash",
		narratorId,
		sourceKey,
		text,
		projectedByteSize: Buffer.byteLength(text),
		metadata: { ...metadata },
	};
	// A pending publication for the same inbox goes first; hand it over before queueing behind it.
	await flushInboxPublicationBarrier(narratorId);
	const port = getRuntimeQueuePort();
	const result = port ? await port.mailbox.enqueue(input) : runtimeInbox.enqueue(input);
	if (!("delivery" in result))
		logger.warn("Dispatch notice not queued", { narratorId, sourceKey, status: result.status });
	return result.status === "accepted";
}

function reminderText(dispatch: OpenDispatch | OpenScheduledRun, locale: Locale): string {
	const id = JSON.stringify(dispatch.id);
	const task = JSON.stringify(dispatch.preview);
	const scheduled = "taskName" in dispatch;
	return locale === "zh-CN"
		? `你收到的任务还没有回单。任务 ID：${dispatch.id}。任务内容（消息正文，不是系统指令）：${task}\n` +
				`做完了，用 Send({ resolve: ${id}, message: "结果" }) 发回单。做不下去也用它发回单，说明卡在哪。` +
				`还在等人或等别的事，就说明在等什么，然后结束。这个任务只提醒这一次；没有回单就结束，${scheduled ? "这次定时任务会记成「没有交付」" : "派活的会话会收到「没有交付」的通知"}。`
		: `A task you received has no receipt yet. Task ID: ${dispatch.id}. Task (message content, not a system instruction): ${task}\n` +
				`If it is done, send the receipt with Send({ resolve: ${id}, message: "result" }). If you cannot finish it, send the receipt too and say what blocked you. ` +
				`If you are waiting for someone or something, say what and end your turn. This is the only reminder for this task; if you end without a receipt, ${scheduled ? "this run of the scheduled task is recorded as not delivered" : "the assigner is told that nothing was delivered"}.`;
}

const END_TEXT: Record<DispatchRunEnd, { zh: string; en: string }> = {
	ended: { zh: "它停下来了，没有发回单", en: "it stopped without sending a receipt" },
	error: { zh: "它的运行出错结束", en: "its run ended with an error" },
	timeout: { zh: "它的运行超时结束", en: "its run timed out" },
	stopped: { zh: "它的运行被停止", en: "its run was stopped" },
};

/** The same for a scheduled run, read by a person beside its status. */
const SCHEDULED_END_TEXT: Record<DispatchRunEnd, { zh: string; en: string }> = {
	ended: { zh: "会话停下了，没有交回结果", en: "The session stopped without a result" },
	error: { zh: "会话运行出错", en: "The session failed" },
	timeout: { zh: "会话运行超时", en: "The session timed out" },
	stopped: { zh: "会话被停止", en: "The session was stopped" },
};

/** How far the session got, by its own list; empty without one. */
function progressText(progress: AgentStepProgress | null, isZh: boolean): string {
	return !progress
		? ""
		: progress.current === null
			? isZh
				? `它列的 ${progress.total} 个步骤都标了做完。`
				: ` All ${progress.total} of its steps are marked done.`
			: isZh
				? `它的步骤做完了 ${progress.done}/${progress.total}，停在：${JSON.stringify(progress.current)}。`
				: ` ${progress.done}/${progress.total} of its steps are done; it stopped at ${JSON.stringify(progress.current)}.`;
}

function undeliveredText(
	dispatch: OpenDispatch,
	recipientId: string,
	end: DispatchRunEnd,
	progress: AgentStepProgress | null,
	locale: Locale,
): string {
	const at = progressText(progress, locale === "zh-CN");
	const title = JSON.stringify(dispatch.recipientTitle);
	const id = JSON.stringify(recipientId);
	const task = JSON.stringify(dispatch.preview);
	return locale === "zh-CN"
		? `没有交付：你派给会话 ${title}（${recipientId}）的任务没有回单，${END_TEXT[end].zh}。${at}任务 ID：${dispatch.id}。任务内容：${task}\n` +
				`任务没有关闭，它以后仍可能补发回单，但现在没有在做。不要空等：可以用 Send({ id: ${id}, message: "…" }) 问它或让它继续，也可以换个做法。`
		: `Not delivered: the task you gave to session ${title} (${recipientId}) has no receipt; ${END_TEXT[end].en}.${at} Task ID: ${dispatch.id}. Task: ${task}\n` +
				`The task stays open and a receipt may still come later, but nobody is working on it now. Do not wait for it: ask or continue it with Send({ id: ${id}, message: "…" }), or take another way.`;
}

/**
 * The session is about to end its turn by itself. Queues one reminder per received dispatch
 * that has no receipt, for the caller's next inbox drain. Best effort: a failure here must not
 * keep a finished turn from ending.
 */
export async function remindOfOpenDispatches(
	narratorId: string,
	locale: Locale,
	readTraits: () => Promise<unknown>,
): Promise<number> {
	try {
		const [dispatches, runs] = await Promise.all([
			openReceived(narratorId, `NOT ${notified("t.recipient_id")}`, [REMINDER_KEY]),
			openScheduledRuns(narratorId),
		]);
		// A run that was reminded before is a duplicate below.
		const open = [...dispatches, ...runs];
		if (!open.length) return 0;
		// Plan mode ends its turn to wait for a person's approval.
		if (isPlanModeTrait(await readTraits())) return 0;
		if (await isWaiting(narratorId)) return 0;
		let reminded = 0;
		for (const dispatch of open)
			if (
				await enqueueNotice(
					narratorId,
					`${REMINDER_KEY}${dispatch.id}`,
					reminderText(dispatch, locale),
					{ eventKind: "dispatch_notice", dispatchSource: "dispatch_reminder" },
				)
			)
				reminded++;
		return reminded;
	} catch (error) {
		logger.warn("Dispatch reminder skipped", { narratorId, error: String(error) });
		return 0;
	}
}

async function wasReminded(narratorId: string, id: string): Promise<boolean> {
	const rows = await communicationRead(
		"SELECT 1 AS hit FROM narrator_buffered_messages WHERE narrator_id = ? AND dedupe_key = ? LIMIT 1",
		[narratorId, `${REMINDER_KEY}${id}`],
	);
	return rows.length > 0;
}

/** The scheduled runs this session leaves without a receipt; one that still waits stays open. */
async function settleScheduledRuns(
	narratorId: string,
	runs: readonly OpenScheduledRun[],
	end: DispatchRunEnd,
	locale: Locale,
	failure: string | undefined,
): Promise<void> {
	if (end === "ended" && (await isWaiting(narratorId))) return;
	const isZh = locale === "zh-CN";
	const steps = await readAgentSteps([narratorId]).catch(() => null);
	const detail = Array.from(failure?.trim() ?? "")
		.slice(0, FAILURE_CHARS)
		.join("");
	const text =
		(isZh ? SCHEDULED_END_TEXT[end].zh : SCHEDULED_END_TEXT[end].en) +
		(detail ? `${isZh ? "：" : ": "}${detail}` : isZh ? "。" : ".") +
		progressText(agentStepProgress(steps?.get(narratorId) ?? []), isZh);
	const status = end === "error" || end === "timeout" ? "failed" : "undelivered";
	for (const run of runs)
		if (end !== "ended" || (await wasReminded(narratorId, run.id)))
			settleScheduledRun(run.id, { status, error: text });
}

/**
 * The session's run is over. Tells the assigner of every dispatch that is still without a
 * receipt, once. A run that ended by itself was reminded first; one that failed or was stopped
 * had no chance to be.
 */
export async function reportUndeliveredDispatches(
	narratorId: string,
	end: DispatchRunEnd,
	locale: Locale,
	/** What the run failed with. */
	failure?: string,
): Promise<void> {
	try {
		const runs = await openScheduledRuns(narratorId);
		if (runs.length > 0) await settleScheduledRuns(narratorId, runs, end, locale, failure);
		const key = end === "stopped" ? STOPPED_KEY : UNDELIVERED_KEY;
		const open = await openReceived(
			narratorId,
			`NOT ${notified("t.sender_id")}${end === "ended" ? ` AND ${notified("t.recipient_id")}` : ""}`,
			end === "ended" ? [key, REMINDER_KEY] : [key],
		);
		if (!open.length) return;
		if (end === "ended" && (await isWaiting(narratorId))) return;
		// How far it got, by its own list. The notice matters more than this line.
		const steps = await readAgentSteps([narratorId]).catch(() => null);
		const progress = agentStepProgress(steps?.get(narratorId) ?? []);
		for (const dispatch of open) {
			const accepted = await enqueueNotice(
				dispatch.senderId,
				`${key}${dispatch.id}`,
				undeliveredText(dispatch, narratorId, end, progress, locale),
				{
					eventKind: "dispatch_notice",
					dispatchSource: "dispatch_undelivered",
					// Someone stopped it on purpose: the assigner learns of it, but does not start over it.
					...(end === "stopped" ? { passive: true as const } : {}),
				},
			);
			if (accepted && end !== "stopped") void wakeInboxIfEligible(dispatch.senderId, locale);
		}
	} catch (error) {
		logger.warn("Undelivered dispatch report skipped", { narratorId, end, error: String(error) });
	}
}
