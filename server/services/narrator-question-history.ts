import type { SQLQueryBindings } from "bun:sqlite";
import { CANVAS_TOOL_NAMES_SQL } from "@shared/gen-ui-tool-policy";
import { sql } from "drizzle-orm";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { OPEN_CANVAS_QUESTIONS_SQL } from "../lib/canvas-question-sql";
import { AppError } from "../lib/errors";

export const QUESTION_HISTORY_LIMIT = 2048;
export const QUESTION_HISTORY_BYTES = 4 * 1024 * 1024;
export const QUESTION_HISTORY_WITHDRAW_REASON = "Question creation was removed from history.";
export type QuestionHistoryStatement = { text: string; values: SQLQueryBindings[] };
export type QuestionHistoryRow = {
	id: string;
	rowid: number;
	canvas_id: string | null;
	canvas_tool_call_id: string | null;
	narrator_id: string;
	tool_call_id: string;
	answer_message_id: string | null;
	status: string;
};
export type QuestionHistoryEvent = {
	question_id: string;
	message_id: string;
	kind: string;
	created_at: string;
	resolution_json: string | null;
	/** SQLite insertion order disambiguates events persisted in the same millisecond. */
	cursor?: number;
};
export type QuestionHistoryInboxRow = {
	id: string;
	narrator_id: string;
	recipient_message_id: string;
};
export function buildQuestionHistoryInboxProgram(
	rows: QuestionHistoryInboxRow[],
): QuestionHistoryStatement[] {
	return rows.map((row) => ({
		text: "UPDATE narrator_buffered_messages SET state='cancelled',receipt_disposition='recipient_deleted',claim_token=NULL,claim_epoch=NULL,claimed_at=NULL WHERE id=? AND narrator_id=? AND recipient_message_id=?",
		values: [row.id, row.narrator_id, row.recipient_message_id],
	}));
}
export type QuestionHistoryResult = {
	affectedQuestionIds: string[];
	withdrawnQuestionIds: string[];
	/** Never send cross-session request ids to the narrator whose history was changed. */
	canvasRequestsChanged?: boolean;
};

type HistoryTx = Pick<BunSQLiteDatabase, "all" | "run">;
type CanvasQuestion = { id: string; tool_id: string };
const CURRENT_SHOW_SQL = `CASE WHEN canvas_id IS NULL THEN canvas_tool_call_id
	ELSE (SELECT a.tool_call_id FROM artifacts a WHERE a.id=narrator_questions.canvas_id) END`;

/** Fixed, bounded display dependencies. Prepare checks even an empty set; each update
 * also pins the original id/display pair so a same-count replacement cannot slip in. */
export function canvasWithdrawalProgram(
	toolIds: ReadonlySet<string>,
	read: (query: QuestionHistoryStatement) => CanvasQuestion[],
) {
	const statements: QuestionHistoryStatement[] = [];
	const checks: (QuestionHistoryStatement & { count: number })[] = [];
	const ids = [...toolIds];
	for (let i = 0; i < ids.length; i += 128) {
		const values = ids.slice(i, i + 128);
		const select = `WITH canvas_shows(tool_id) AS (VALUES ${values.map(() => "(?)").join(",")})
			${OPEN_CANVAS_QUESTIONS_SQL}`;
		const rows = read({
			text: `${select} LIMIT ?`,
			values: [...values, QUESTION_HISTORY_LIMIT - statements.length + 1],
		});
		if (statements.length + rows.length > QUESTION_HISTORY_LIMIT)
			throw new AppError("Too many canvas requests depend on this history", 409);
		checks.push({
			text: `SELECT count(*) AS n FROM (${select} LIMIT ${rows.length + 1})`,
			values,
			count: rows.length,
		});
		for (const row of rows) {
			statements.push({
				text: `UPDATE narrator_questions SET status='withdrawn', withdraw_reason='Canvas display was removed from history.'
					WHERE id=? AND status='open' AND origin='input_request' AND ${CURRENT_SHOW_SQL}=?`,
				values: [row.id, row.tool_id],
			});
		}
	}
	return { statements, checks };
}

export function withdrawCanvasRequestsInTransaction(tx: HistoryTx, toolIds: ReadonlySet<string>) {
	const plan = canvasWithdrawalProgram(toolIds, (query) =>
		tx.all<CanvasQuestion>(questionHistorySql(query)),
	);
	for (const statement of plan.statements) tx.run(questionHistorySql(statement));
	return plan.statements.length > 0;
}

/** Pure, fixed row program. Never executes SQL or expands its supplied read/write set. */
export function buildQuestionHistoryProgram(
	question: QuestionHistoryRow,
	events: QuestionHistoryEvent[],
	deletedMessageIds: ReadonlySet<string>,
	requestRemoved: boolean,
	questionDeleted = false,
): {
	statements: QuestionHistoryStatement[];
	withdrawn: boolean;
	reopen?: QuestionHistoryStatement;
} {
	const statements: QuestionHistoryStatement[] = [];
	const removed = events.filter(
		(event) => questionDeleted || deletedMessageIds.has(event.message_id),
	);
	for (const event of removed) {
		statements.push({
			text: "DELETE FROM narrator_question_events WHERE question_id=? AND message_id=?",
			values: [question.id, event.message_id],
		});
	}
	if (questionDeleted) return { statements, withdrawn: true };
	if (requestRemoved) {
		statements.push({
			text: "UPDATE narrator_questions SET status='withdrawn',answer_message_id=NULL,resolution_json=NULL,answers_json=NULL,annotations_json=NULL,decided_by=NULL,decided_at=NULL,submission_id=NULL,withdraw_reason=? WHERE id=? AND narrator_id=?",
			values: [QUESTION_HISTORY_WITHDRAW_REASON, question.id, question.narrator_id],
		});
		return { statements, withdrawn: true };
	}
	if (question.answer_message_id && deletedMessageIds.has(question.answer_message_id)) {
		const latest = events
			.filter((event) => !deletedMessageIds.has(event.message_id))
			.sort(
				(a, b) =>
					(b.cursor ?? 0) - (a.cursor ?? 0) ||
					b.created_at.localeCompare(a.created_at) ||
					b.message_id.localeCompare(a.message_id),
			)[0];
		if (latest) {
			statements.push({
				text: "UPDATE narrator_questions SET status=?,answer_message_id=?,resolution_json=?,withdraw_reason=NULL WHERE id=? AND narrator_id=?",
				values: [
					latest.kind === "dismissal" ? "dismissed" : "answered",
					latest.message_id,
					latest.resolution_json,
					question.id,
					question.narrator_id,
				],
			});
		} else {
			// Run only after every removed creation has vacated both unique indexes. A
			// surviving request wins. Missing evidence is permanent; ACL/archive is not.
			return {
				statements,
				withdrawn: false,
				reopen: {
					text: `UPDATE narrator_questions SET status=CASE
					WHEN canvas_id IS NOT NULL AND EXISTS (
						SELECT 1 FROM narrator_questions active WHERE active.status='open'
						AND active.canvas_id=narrator_questions.canvas_id
					) THEN 'withdrawn'
					WHEN canvas_tool_call_id IS NOT NULL AND EXISTS (
						SELECT 1 FROM narrator_questions active WHERE active.status='open'
						AND active.canvas_tool_call_id=narrator_questions.canvas_tool_call_id
					) THEN 'withdrawn'
					WHEN (canvas_id IS NOT NULL OR canvas_tool_call_id IS NOT NULL) AND NOT EXISTS (
						SELECT 1 FROM narrator_tool_calls display
						JOIN narrator_tool_outputs o ON o.tool_call_id=display.id
						JOIN narrators source ON source.id=display.narrator_id
						WHERE display.id=${CURRENT_SHOW_SQL} AND NOT display.output_cleared
						AND display.execution_origin_tool_call_id IS NULL AND source.deleted_at IS NULL
						AND EXISTS (SELECT 1 FROM narrator_message_refs r WHERE r.narrator_id=display.narrator_id
							AND r.message_id=display.message_id)
					) THEN 'withdrawn' ELSE 'open' END,
					answer_message_id=NULL,resolution_json=NULL,answers_json=NULL,annotations_json=NULL,
					decided_by=NULL,decided_at=NULL,withdraw_reason=NULL,submission_id=NULL,
					assignment_version=CASE WHEN origin='input_request' THEN assignment_version+1 ELSE assignment_version END
					WHERE id=? AND narrator_id=?`,
					values: [question.id, question.narrator_id],
				},
			};
		}
	}
	return { statements, withdrawn: false };
}

export const QUESTION_HISTORY_COLUMNS =
	"q.id,q.rowid,q.narrator_id,q.tool_call_id,q.answer_message_id,q.status,q.canvas_id,q.canvas_tool_call_id";

/** If several surviving creations lose receipts together, the most recent gets first claim. */
export function newestQuestionsFirst(questions: Iterable<QuestionHistoryRow>) {
	return [...questions].sort((a, b) => b.rowid - a.rowid);
}
export function questionHistorySql(statement: QuestionHistoryStatement) {
	const chunks = statement.text.split("?");
	return sql.join(
		chunks.flatMap((chunk, index) =>
			index < statement.values.length
				? [sql.raw(chunk), sql`${statement.values[index]}`]
				: [sql.raw(chunk)],
		),
		sql.raw(""),
	);
}

/** Call before deleting refs/tools. Only the original owner edits answers and requests;
 * removing a display also retires any open assignment that depends on it, across sessions. */
export function reconcileQuestionHistoryInTransaction(
	tx: HistoryTx,
	narratorId: string,
	input: {
		/** Only the caller's selected refs and tool blocks can rewrite its question history. */
		deletedMessageIds: string[];
		deletedToolBlocks?: { messageId: string; toolUseId: string }[];
		/** Canvas tool PKs from proven orphan cleanup or owner COW, not additional selections. */
		derivedDisplayToolIds?: readonly string[];
	},
): QuestionHistoryResult {
	if (
		input.deletedMessageIds.length + (input.deletedToolBlocks?.length ?? 0) >
		QUESTION_HISTORY_LIMIT
	)
		throw new AppError("Question history mutation exceeds its bounded target set", 409);
	if ((input.derivedDisplayToolIds?.length ?? 0) > QUESTION_HISTORY_LIMIT)
		throw new AppError("Too many canvas displays in this history", 409);
	const deleted = new Set(input.deletedMessageIds);
	const questions = new Map<string, QuestionHistoryRow>();
	const requests = new Set<string>();
	const read = <T>(text: string, values: SQLQueryBindings[]) =>
		tx.all<T>(questionHistorySql({ text, values }));
	const add = (rows: QuestionHistoryRow[], request: boolean) => {
		for (const row of rows) {
			questions.set(row.id, row);
			if (request) requests.add(row.id);
		}
		if (questions.size > QUESTION_HISTORY_LIMIT)
			throw new AppError("Too many question history rows", 409);
	};
	const displays = new Set(input.derivedDisplayToolIds);
	const collectDisplays = (messageId: string, toolUseId?: string) => {
		// Another holder unlinking a shared message does not invalidate the original show.
		for (const row of read<{ id: string }>(
			`SELECT t.id FROM narrator_tool_calls t INDEXED BY idx_toolcalls_message
			 WHERE t.message_id=? AND t.tool_name IN ${CANVAS_TOOL_NAMES_SQL} AND (t.narrator_id=? OR NOT EXISTS (
				SELECT 1 FROM narrator_message_refs r WHERE r.message_id=t.message_id AND r.narrator_id<>?
			 )) ${toolUseId === undefined ? "" : "AND t.tool_use_id=?"} LIMIT ?`,
			[
				messageId,
				narratorId,
				narratorId,
				...(toolUseId === undefined ? [] : [toolUseId]),
				QUESTION_HISTORY_LIMIT + 1,
			],
		))
			displays.add(row.id);
		if (displays.size > QUESTION_HISTORY_LIMIT)
			throw new AppError("Too many canvas displays in this history", 409);
	};
	for (const messageId of deleted) {
		collectDisplays(messageId);
		add(
			read(
				`SELECT ${QUESTION_HISTORY_COLUMNS} FROM narrator_tool_calls t INDEXED BY idx_toolcalls_message CROSS JOIN narrator_questions q INDEXED BY idx_narrator_questions_tool_call ON q.tool_call_id=t.id WHERE q.narrator_id=? AND t.message_id=? LIMIT ?`,
				[narratorId, messageId, QUESTION_HISTORY_LIMIT + 1],
			),
			true,
		);
		add(
			read(
				`SELECT ${QUESTION_HISTORY_COLUMNS} FROM narrator_question_events e CROSS JOIN narrator_questions q ON q.id=e.question_id WHERE q.narrator_id=? AND e.message_id=? LIMIT 1`,
				[narratorId, messageId],
			),
			false,
		);
		add(
			read(
				`SELECT ${QUESTION_HISTORY_COLUMNS} FROM narrator_questions q INDEXED BY idx_narrator_questions_answer_message WHERE q.narrator_id=? AND q.answer_message_id=? LIMIT ?`,
				[narratorId, messageId, QUESTION_HISTORY_LIMIT + 1],
			),
			false,
		);
	}
	for (const block of input.deletedToolBlocks ?? []) {
		if (deleted.has(block.messageId)) continue;
		collectDisplays(block.messageId, block.toolUseId);
		add(
			read(
				`SELECT ${QUESTION_HISTORY_COLUMNS} FROM narrator_tool_calls t INDEXED BY idx_toolcalls_message CROSS JOIN narrator_questions q INDEXED BY idx_narrator_questions_tool_call ON q.tool_call_id=t.id WHERE q.narrator_id=? AND t.message_id=? AND t.tool_use_id=? LIMIT ?`,
				[narratorId, block.messageId, block.toolUseId, QUESTION_HISTORY_LIMIT + 1],
			),
			true,
		);
	}
	const result: QuestionHistoryResult = { affectedQuestionIds: [], withdrawnQuestionIds: [] };
	let eventCount = 0;
	let bytes = 0;
	const inboxRows = new Map<string, QuestionHistoryInboxRow>();
	const reopens = new Map<string, QuestionHistoryStatement>();
	for (const question of newestQuestionsFirst(questions.values())) {
		const sizes = read<{ bytes: number }>(
			"SELECT coalesce(octet_length(resolution_json),0) AS bytes FROM narrator_question_events WHERE question_id=? LIMIT ?",
			[question.id, QUESTION_HISTORY_LIMIT + 1],
		);
		eventCount += sizes.length;
		bytes += sizes.reduce((sum, row) => sum + row.bytes, 0);
		if (eventCount > QUESTION_HISTORY_LIMIT || bytes > QUESTION_HISTORY_BYTES)
			throw new AppError("Question history event budget exceeded", 409);
		const events = read<QuestionHistoryEvent>(
			"SELECT question_id,message_id,kind,created_at,resolution_json,rowid AS cursor FROM narrator_question_events WHERE question_id=? LIMIT ?",
			[question.id, QUESTION_HISTORY_LIMIT + 1],
		);
		for (const eventId of new Set([
			...events
				.filter((event) => requests.has(question.id) || deleted.has(event.message_id))
				.map((event) => event.message_id),
			...(question.answer_message_id &&
			(requests.has(question.id) || deleted.has(question.answer_message_id))
				? [question.answer_message_id]
				: []),
		])) {
			for (const row of read<QuestionHistoryInboxRow>(
				"SELECT id,narrator_id,recipient_message_id FROM narrator_buffered_messages INDEXED BY idx_nbm_reserved WHERE narrator_id=? AND recipient_message_id=? AND kind='task_notice' AND source_key=? LIMIT ?",
				[narratorId, eventId, `question-answer:${eventId}`, QUESTION_HISTORY_LIMIT + 1],
			))
				inboxRows.set(row.id, row);
			if (inboxRows.size > QUESTION_HISTORY_LIMIT)
				throw new AppError("Question inbox history budget exceeded", 409);
		}
		const plan = buildQuestionHistoryProgram(question, events, deleted, requests.has(question.id));
		for (const statement of plan.statements) tx.run(questionHistorySql(statement));
		if (plan.statements.length || plan.reopen) result.affectedQuestionIds.push(question.id);
		if (plan.withdrawn) result.withdrawnQuestionIds.push(question.id);
		if (plan.reopen) reopens.set(question.id, plan.reopen);
	}
	for (const statement of reopens.values()) tx.run(questionHistorySql(statement));
	// The refs are still here. Include any request just reopened on a disappearing display.
	if (withdrawCanvasRequestsInTransaction(tx, displays)) result.canvasRequestsChanged = true;
	for (const id of reopens.keys()) {
		if (
			read("SELECT id FROM narrator_questions WHERE id=? AND status='withdrawn' LIMIT 1", [id])
				.length
		)
			result.withdrawnQuestionIds.push(id);
	}
	for (const statement of buildQuestionHistoryInboxProgram([...inboxRows.values()]))
		tx.run(questionHistorySql(statement));
	return result;
}
