/**
 * Requests the system makes for a session that stops with a dispatch unfinished
 * (`dispatch-receipts.ts`): "this is where I stopped, this is what I wait for", addressed to the
 * session that gave it the dispatch.
 *
 * A request is an ordinary message task (`agent_message_tasks`) from the stopped session to its
 * assigner, so the assigner answers it like any task, with `Send({ resolve })`. That receipt is
 * what tells handing over what was asked for from merely writing: while a request is open, the
 * session may be written to and stop again as often as it likes without another notice.
 *
 * It is told from a task an agent wrote by its ID, which outlives its mailbox row (a restored
 * backup brings the tasks, not the mailbox).
 */
import { type SQL, sql } from "drizzle-orm";
import { generateId } from "../../lib/id";

export const STOP_REQUEST_KEY = "dispatch-request:";

const ID_PREFIX = "stopreq-";
export const newStopRequestId = () => `${ID_PREFIX}${generateId()}`;

/** SQL: whether the row `task` of `agent_message_tasks` is such a request. */
export const isStopRequest = (task: string) =>
	`substr(${task}.source_inbox_id, 1, ${ID_PREFIX.length}) = '${ID_PREFIX}'`;

/**
 * SQL that takes back the open requests of `stoppedId` to `assignerId`: all of them, or only those
 * the assigner has not read. A notice still in its queue goes too.
 */
function withdraw(
	stoppedId: string,
	assignerId: string,
	{ onlyUnread = false, keepRowId = "" } = {},
): SQL[] {
	const prefix = `${STOP_REQUEST_KEY}${stoppedId}:`;
	const unread = onlyUnread
		? sql`AND EXISTS (SELECT 1 FROM narrator_buffered_messages rq WHERE rq.narrator_id = ${assignerId}
				AND rq.recipient_message_id = agent_message_tasks.source_inbox_id AND rq.state = 'queued')`
		: sql``;
	return [
		sql`DELETE FROM agent_message_tasks WHERE sender_id = ${stoppedId} AND recipient_id = ${assignerId}
			AND receipt_inbox_id IS NULL AND ${sql.raw(isStopRequest("agent_message_tasks"))} ${unread}`,
		sql`UPDATE narrator_buffered_messages SET state = 'cancelled',
				last_error = 'The session went on', updated_at = ${new Date().toISOString()}
			WHERE narrator_id = ${assignerId} AND state = 'queued' AND kind = 'task_notice'
				AND id <> ${keepRowId} AND substr(dedupe_key, 1, ${prefix.length}) = ${prefix}`,
	];
}

/** Before the request that comes with the mailbox row `rowId`: a session has at most one open with each assigner. */
export const replaceStopRequests = (stoppedId: string, assignerId: string, rowId: string): SQL[] =>
	withdraw(stoppedId, assignerId, { keepRowId: rowId });

/** Once `stoppedId` has nothing left to finish for `assignerId`. */
export const withdrawStopRequests = (stoppedId: string, assignerId: string): SQL[] =>
	withdraw(stoppedId, assignerId);

/**
 * With a message `fromId` sends to `toId`, in its transaction. `fromId` has not read the request,
 * so the message is no reply to it: `toId` goes on with the message and says anew where it stops.
 */
export const withdrawUnreadStopRequests = (fromId: string, toId: string): SQL[] =>
	withdraw(toId, fromId, { onlyUnread: true });

/** A dispatch from `assignerId` that `workerId` has yet to finish. */
export const openDispatchesBetween = (assignerId: string, workerId: string): SQL =>
	sql`SELECT 1 AS hit FROM agent_message_tasks t WHERE t.sender_id = ${assignerId}
		AND t.recipient_id = ${workerId} AND t.receipt_inbox_id IS NULL
		AND NOT ${sql.raw(isStopRequest("t"))} LIMIT 1`;
