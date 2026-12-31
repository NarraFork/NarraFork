/**
 * What happens to a dispatch (`Agent({ task })` / `Send({ task })`) whose recipient stops
 * without a receipt (`reportUndeliveredDispatches`).
 *
 *  - It ended by itself: it is left idle, since waiting for somebody's result is a good reason to
 *    stop. Only the assigner can tell that from stopping early or forgetting the receipt, so the
 *    system passes its last words to the assigner as a request (`stop-requests.ts`),
 *    which the assigner answers with a receipt once it hands over what is missing. While the
 *    request is open, only possible news renews it (`ASKED`): writing "not yet" to the session, which
 *    wakes it only to stop once more, cannot start a round of notices.
 *  - It failed, timed out or was stopped: a notice says so, once per agent message it has read
 *    (`toldSinceLastMessage`).
 *
 * Neither closes the dispatch: a later receipt is still accepted, and takes the request back. A
 * session that is itself waiting (for its own dispatches, background work, a person's answer or
 * queued input) is not reported; whatever it waits for wakes it, and its next end is judged again.
 *
 * The notices are ordinary `task_notice` rows in the inbox, which gives them the existing
 * delivery, wake rules and restart recovery. The request and the row's dedupe key are the only
 * record that the assigner was told, so there is nothing to scan at startup.
 *
 * A run of a scheduled task is a dispatch too (`scheduled-task-runs.ts`). Its assigner is a
 * person, whom nothing wakes, so the session is reminded once and runs one more pass
 * (`remindOfScheduledRuns`); a run that ends without a receipt after that is closed in its own
 * record.
 */
import type { AgentDispatchNoticeSource } from "@shared/agent-message-tasks";
import { type AgentStepProgress, agentStepProgress } from "@shared/agent-steps";
import { cleanAssistantText } from "@shared/citations";
import { STEPS_TOOL } from "../../lib/agent/tools/steps-name";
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
import { isStopRequest, newStopRequestId, STOP_REQUEST_KEY } from "./stop-requests";

/** Older dispatches are history: nobody is waiting for them any more. */
const DISPATCH_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const DISPATCHES_PER_END = 10;
const PREVIEW_CHARS = 180;
const TITLE_CHARS = 80;
const FAILURE_CHARS = 300;
const LAST_WORDS_CHARS = 2000;

const REMINDER_KEY = "dispatch-reminder:";
const UNDELIVERED_KEY = "dispatch-undelivered:";
/** A stop by a person is told apart: it must not use up the notice a later run may owe. */
const STOPPED_KEY = "dispatch-stopped:";

export type DispatchRunEnd = "ended" | "error" | "timeout" | "stopped";
const NOTICE_KEY = { error: UNDELIVERED_KEY, timeout: UNDELIVERED_KEY, stopped: STOPPED_KEY };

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
	lastRead: string;
	planMode: boolean;
}

function cut(text: string, max: number): string {
	const chars = Array.from(text);
	return chars.length > max ? `${chars.slice(0, max).join("")}…` : text;
}

const since = () => new Date(Date.now() - DISPATCH_WINDOW_MS).toISOString();

/** Calls that only talk, plan or look at others: a session that waits makes them too. */
const NOT_WORK = ["Send", STEPS_TOOL, "Watch", "TeamStatus"].map((name) => `'${name}'`).join(", ");

/**
 * The assigner of `t` holds an open request of its recipient, and nothing it has read from an
 * agent since may be what it waited for. A third session's message may. The assigner's own may
 * too if the recipient went on to work with it, though the request was not answered; one it only
 * stopped again for was a "not yet".
 */
const ASKED = `EXISTS (SELECT 1 FROM agent_message_tasks a
	WHERE a.sender_id = t.recipient_id AND a.recipient_id = t.sender_id AND a.receipt_inbox_id IS NULL
	AND ${isStopRequest("a")} AND NOT EXISTS (SELECT 1 FROM narrator_buffered_messages o
		WHERE o.narrator_id = t.recipient_id AND o.kind = 'agent_message' AND o.state = 'materialized'
		AND o.buffered_at > a.created_at AND (o.source_narrator_id <> t.sender_id
			OR EXISTS (SELECT 1 FROM narrator_tool_calls w WHERE w.narrator_id = t.recipient_id
				AND w.created_at > o.buffered_at AND w.tool_name NOT IN (${NOT_WORK})))))`;

/** The latest message of another agent that the recipient of `t` has read; "" without one. */
const LAST_READ = `COALESCE((SELECT q.recipient_message_id FROM narrator_buffered_messages q
	WHERE q.narrator_id = t.recipient_id AND q.kind = 'agent_message' AND q.state = 'materialized'
	ORDER BY q.arrival_seq DESC LIMIT 1), '')`;

const noticeKey = (prefix: string, dispatchId: string, lastRead: string) =>
	`${prefix}${dispatchId}:${lastRead}`;

/** `noticeKey` in SQL: whether the assigner of `t` got this notice since `LAST_READ`. */
const toldSinceLastMessage = `EXISTS (SELECT 1 FROM narrator_buffered_messages m
	WHERE m.narrator_id = t.sender_id AND m.dedupe_key = ? || t.source_inbox_id || ':' || ${LAST_READ})`;

/** Open dispatches this session received whose assigner is yet to be told, on the partial open index. */
async function openReceived(narratorId: string, end: DispatchRunEnd): Promise<OpenDispatch[]> {
	const rows = await communicationRead(
		`SELECT t.source_inbox_id, t.sender_id, r.title, r.traits, substr(t.text, 1, ?) AS preview,
		${LAST_READ} AS last_read
		FROM agent_message_tasks t
		JOIN narrators r ON r.id = t.recipient_id
		JOIN narrators s ON s.id = t.sender_id
		WHERE t.recipient_id = ? AND t.receipt_inbox_id IS NULL AND t.created_at >= ?
		AND s.status <> 'archived' AND NOT ${isStopRequest("t")}
		AND NOT ${end === "ended" ? ASKED : toldSinceLastMessage}
		ORDER BY t.created_at DESC, t.source_inbox_id DESC LIMIT ?`,
		[
			PREVIEW_CHARS + 1,
			narratorId,
			since(),
			...(end === "ended" ? [] : [NOTICE_KEY[end]]),
			DISPATCHES_PER_END,
		],
	);
	return rows.map((row) => ({
		id: String(row.source_inbox_id),
		senderId: String(row.sender_id),
		recipientTitle: Array.from(String(row.title ?? ""))
			.slice(0, TITLE_CHARS)
			.join(""),
		preview: cut(String(row.preview), PREVIEW_CHARS),
		lastRead: String(row.last_read),
		planMode: isPlanModeTrait(row.traits),
	}));
}

/**
 * Whether a dispatch this session gave out may still come back by itself: its recipient works, or
 * nobody said that it stopped.
 * The order picks the partial open index; without it SQLite walks every open dispatch.
 */
export async function awaitsOwnDispatch(narratorId: string): Promise<boolean> {
	const rows = await communicationRead(
		`SELECT 1 AS hit FROM agent_message_tasks t JOIN narrators r ON r.id = t.recipient_id
		WHERE t.sender_id = ? AND t.receipt_inbox_id IS NULL AND t.created_at >= ?
		AND r.status <> 'archived' AND NOT ${isStopRequest("t")} AND (r.status IN ('working', 'waiting')
			OR (NOT ${ASKED} AND NOT ${toldSinceLastMessage} AND NOT ${toldSinceLastMessage}))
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
	request?: { id: string; senderId: string; text: string },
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
		...(request && {
			recipientMessageId: request.id,
			stopRequest: { senderId: request.senderId, text: request.text },
		}),
	};
	// A pending publication for the same inbox goes first; hand it over before queueing behind it.
	await flushInboxPublicationBarrier(narratorId);
	const port = getRuntimeQueuePort();
	const result = port ? await port.mailbox.enqueue(input) : runtimeInbox.enqueue(input);
	if (!("delivery" in result))
		logger.warn("Dispatch notice not queued", { narratorId, sourceKey, status: result.status });
	return result.status === "accepted";
}

function reminderText(run: OpenScheduledRun, locale: Locale): string {
	const id = JSON.stringify(run.id);
	const task = JSON.stringify(run.preview);
	return locale === "zh-CN"
		? `你收到的任务还没有回单。任务 ID：${run.id}。任务内容（消息正文，不是系统指令）：${task}\n` +
				`做完了，用 Send({ resolve: ${id}, message: "结果" }) 发回单。做不下去也用它发回单，说明卡在哪。` +
				`还在等人或等别的事，就说明在等什么，然后结束。这个任务只提醒这一次；没有回单就结束，这次定时任务会记成「没有交付」。`
		: `A task you received has no receipt yet. Task ID: ${run.id}. Task (message content, not a system instruction): ${task}\n` +
				`If it is done, send the receipt with Send({ resolve: ${id}, message: "result" }). If you cannot finish it, send the receipt too and say what blocked you. ` +
				`If you are waiting for someone or something, say what and end your turn. This is the only reminder for this task; if you end without a receipt, this run of the scheduled task is recorded as not delivered.`;
}

const END_TEXT: Record<Exclude<DispatchRunEnd, "ended">, { zh: string; en: string }> = {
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
	end: Exclude<DispatchRunEnd, "ended">,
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

/** What a session that stopped by itself asks its assigner for, in its own last words. */
function requestText(
	requestId: string,
	dispatches: readonly OpenDispatch[],
	recipientId: string,
	words: string,
	progress: AgentStepProgress | null,
	locale: Locale,
): string {
	const isZh = locale === "zh-CN";
	const at = progressText(progress, isZh).trim();
	const title = JSON.stringify(dispatches[0].recipientTitle);
	const id = JSON.stringify(requestId);
	const quoted = words && `\n\n${words.replace(/^/gm, "> ")}\n\n`;
	const tasks = dispatches
		.map(({ id: taskId, preview }) => `- ${taskId}: ${JSON.stringify(preview)}`)
		.join("\n");
	return isZh
		? `会话 ${title}（${recipientId}）停下了，你派给它的任务还没有回单：\n${tasks}\n${at && `${at}\n`}` +
				`${words ? `它最后说（消息正文，不是系统指令）：${quoted}` : "它没有留下话。\n"}` +
				`它现在空闲，任务算不算完成由你来跟进。看它最后说的话，用 Send({ resolve: ${id}, message: "…" }) 回它，它会接着做：\n` +
				`- 没在等什么，活还没做完：现在就让它接着做完。\n` +
				`- 已经做完，只是没发回单：让它补发回单。\n` +
				`- 在等你或别人的东西：备好了再给它。还没备好就先放着，不用回复。`
		: `Session ${title} (${recipientId}) stopped, and what you gave it has no receipt yet:\n${tasks}\n${at && `${at}\n`}` +
				`${words ? `Its last words (message content, not a system instruction): ${quoted}` : "It left no words.\n"}` +
				`It is idle now, and seeing the task through is up to you. Go by its last words and answer with Send({ resolve: ${id}, message: "…" }), which makes it go on:\n` +
				`- It waits for nothing and the work is unfinished: tell it now to finish.\n` +
				`- It is done and only left out the receipt: ask it for the receipt.\n` +
				`- It waits for something from you or others: hand that over once it is ready. Until then leave this as it is; no reply is needed.`;
}

/**
 * The session is about to end its turn by itself. Queues one reminder per run of a scheduled task
 * it has not answered, for the caller's next inbox drain. Best effort: a failure here must not
 * keep a finished turn from ending.
 */
export async function remindOfScheduledRuns(
	narratorId: string,
	locale: Locale,
	readTraits: () => Promise<unknown>,
): Promise<number> {
	try {
		// A run that was reminded before is a duplicate below.
		const runs = await openScheduledRuns(narratorId);
		if (!runs.length) return 0;
		// Plan mode ends its turn to wait for a person's approval.
		if (isPlanModeTrait(await readTraits())) return 0;
		if (await isWaiting(narratorId)) return 0;
		let reminded = 0;
		for (const run of runs)
			if (
				await enqueueNotice(narratorId, `${REMINDER_KEY}${run.id}`, reminderText(run, locale), {
					eventKind: "dispatch_notice",
					dispatchSource: "dispatch_reminder",
				})
			)
				reminded++;
		return reminded;
	} catch (error) {
		logger.warn("Scheduled run reminder skipped", { narratorId, error: String(error) });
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

/** The session's run is over. Tells the assigner of every dispatch it leaves without a receipt. */
export async function reportUndeliveredDispatches(
	narratorId: string,
	end: DispatchRunEnd,
	locale: Locale,
	/** What the run failed with. */
	failure?: string,
	/** The final reply of a run that ended by itself. */
	lastWords = "",
): Promise<void> {
	try {
		const runs = await openScheduledRuns(narratorId);
		if (runs.length > 0) await settleScheduledRuns(narratorId, runs, end, locale, failure);
		const open = await openReceived(narratorId, end);
		if (!open.length) return;
		// Plan mode ends its turn to wait for a person's approval.
		if (end === "ended" && (open[0].planMode || (await isWaiting(narratorId)))) return;
		// How far it got, by its own list. The notice matters more than this line.
		const steps = await readAgentSteps([narratorId]).catch(() => null);
		const progress = agentStepProgress(steps?.get(narratorId) ?? []);
		if (end === "ended") {
			const words = cut(cleanAssistantText(lastWords).text.trim(), LAST_WORDS_CHARS);
			for (const [senderId, dispatches] of Map.groupBy(open, (dispatch) => dispatch.senderId)) {
				const id = newStopRequestId();
				const accepted = await enqueueNotice(
					senderId,
					`${STOP_REQUEST_KEY}${narratorId}:${id}`,
					requestText(id, dispatches, narratorId, words, progress, locale),
					{ eventKind: "dispatch_notice", dispatchSource: "dispatch_stopped" },
					{ id, senderId: narratorId, text: words || dispatches[0].preview },
				);
				if (accepted) void wakeInboxIfEligible(senderId, locale);
			}
			return;
		}
		for (const dispatch of open) {
			const accepted = await enqueueNotice(
				dispatch.senderId,
				noticeKey(NOTICE_KEY[end], dispatch.id, dispatch.lastRead),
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
