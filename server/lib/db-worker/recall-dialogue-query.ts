import { CANVAS_TOOL_NAMES } from "../../../shared/gen-ui-tool-policy";
import type { RecallCursor, RecallPagination } from "../recall-contract";
import type { RecallQuery, RecallQueryRows } from "./recall-effective-refs";
import type { RecallConversationInput } from "./recall-reader";
import { recallDialogueTextSql } from "./recall-sender";

// Count raw refs, not matches: even a conversation consisting entirely of tools is pageable.
const SCAN_PER_DIRECTION = 512;
export const DIALOGUE_TOOLS = `'AskUserQuestion', ${CANVAS_TOOL_NAMES.map((name) => `'${name}'`).join(", ")}, 'ExitPlanMode'`;

/** Keep the common, materialized case on (narrator_id, message_id), including reverse links. */
export function dialogueRefScope(ownOnly: boolean) {
	return ownOnly
		? "narrator_message_refs r WHERE r.narrator_id = (SELECT narrator_id FROM recall_ref_sources WHERE depth = 0) AND (SELECT valid FROM recall_lineage_guard)"
		: "effective_recall_refs r WHERE true";
}

interface Window {
	matches: RecallCursor[];
	first?: RecallCursor;
	resume?: RecallCursor;
}
interface Page {
	ids: string[];
	pagination: RecallPagination;
	scanTruncated: boolean;
}

type EffectiveQuery = (
	sql: string,
	params: RecallQuery["params"],
	orderBy: string,
) => Generator<RecallQuery, RecallQueryRows, RecallQueryRows>;

/** A dialogue window is bounded *before* the message filters and interaction lookups. The
 * extra raw ref tells us whether to resume even if none of this window was dialogue. */
export function* dialoguePage(
	input: RecallConversationInput,
	postgres: boolean,
	ownOnly: boolean,
	lineage: string[],
	filter: string,
	filterParams: RecallQuery["params"],
	effectiveQuery: EffectiveQuery,
	anchor?: RecallCursor,
): Generator<RecallQuery, Page, RecallQueryRows> {
	const cursor = anchor ?? input.cursor;
	const direction = input.direction ?? (anchor ? "around" : "older");
	const refs = dialogueRefScope(ownOnly);
	const sources = lineage.map(() => "?").join(",");
	const compact = ownOnly
		? "r.is_compact = 0"
		: `NOT EXISTS (SELECT 1 FROM narrator_message_refs cr WHERE cr.message_id = m.id
			AND cr.is_compact = 1 AND cr.narrator_id IN (${sources}))`;
	function* scan(side: "older" | "newer"): Generator<RecallQuery, Window, RecallQueryRows> {
		if (cursor === undefined && side !== direction) return { matches: [] };
		const order = side === "older" ? "DESC" : "ASC";
		// Around includes the anchor on the newer side. For one-way reads the opposite
		// window is only a presence probe, and includes the excluded input cursor.
		const inclusive = anchor ? side === "newer" : side !== direction;
		const op = (side === "older" ? "<" : ">") + (inclusive ? "=" : "");
		const bound =
			cursor === undefined
				? ""
				: typeof cursor === "number"
					? `AND r.seq ${op} ?`
					: `AND (r.seq, r.message_id) ${op} (?, ?)`;
		const args =
			cursor === undefined
				? []
				: typeof cursor === "number"
					? [cursor]
					: [cursor.seq, cursor.messageId];
		const raw = yield* effectiveQuery(
			`WITH dialogue_window AS MATERIALIZED (
				SELECT r.message_id, r.seq${ownOnly ? ", r.narrator_id, r.is_compact" : ""}
				FROM ${refs} ${bound} ORDER BY r.seq ${order}, r.message_id ${order}
				LIMIT ${SCAN_PER_DIRECTION + 1}
			) SELECT r.message_id AS id, r.seq,
				CASE WHEN m.id IS NULL THEN false
				WHEN ${recallDialogueTextSql(postgres)} THEN true
				WHEN m.role = 'assistant' AND coalesce(m.origin, 'assistant') = 'assistant' THEN
					EXISTS (SELECT 1 FROM narrator_tool_calls tc WHERE tc.message_id = m.id AND NOT tc.is_internal
						AND tc.narrator_id IN (${sources}) AND tc.tool_name IN (${DIALOGUE_TOOLS}))
				WHEN m.role = 'user' AND m.origin = 'user' THEN ${dialogueQuestionSql(ownOnly, sources)} IS NOT NULL
				ELSE false END AS visible
			FROM dialogue_window r LEFT JOIN narrator_messages m ON m.id = r.message_id
				AND (${filter}) AND ${compact}`,
			[...args, ...lineage, ...lineage, ...filterParams, ...(ownOnly ? [] : lineage)],
			`seq ${order}, id ${order}`,
		);
		const key = (row: Record<string, unknown>): RecallCursor => ({
			seq: Number(row.seq),
			messageId: String(row.id),
		});
		const window = raw.slice(0, SCAN_PER_DIRECTION);
		return {
			matches: window.filter((row) => row.visible).map(key),
			first: window.length ? key(window[0]) : undefined,
			resume: raw.length > window.length ? key(window[window.length - 1]) : undefined,
		};
	}
	const older = yield* scan("older");
	const newer = yield* scan("newer");
	const before =
		direction === "older"
			? input.limit
			: direction === "newer"
				? 0
				: Math.max(Math.floor(input.limit / 2), input.limit - newer.matches.length);
	const left = older.matches.slice(0, before);
	const right = newer.matches.slice(0, direction === "older" ? 0 : input.limit - left.length);
	const page = [...left.reverse(), ...right];
	const moreOlder = older.matches.length > left.length;
	const moreNewer = newer.matches.length > right.length;
	// Never jump across a match we located but did not return. Once all matches on a side
	// were returned we can skip its scanned run of noise (also on an entirely empty page).
	const resumeOlder = !moreOlder && older.resume;
	const resumeNewer = !moreNewer && newer.resume;
	return {
		ids: page.map((row) => row.messageId),
		scanTruncated: Boolean(resumeOlder || resumeNewer),
		pagination: {
			hasOlder: moreOlder || Boolean(resumeOlder),
			hasNewer: moreNewer || Boolean(resumeNewer),
			olderCursor: resumeOlder || page[0] || newer.first || null,
			newerCursor: resumeNewer || page.at(-1) || older.first || null,
		},
	};
}

/** Async answers and supplements are user-authored injections. Use the persisted relation,
 * not the text of the receipt; a fork must also be able to read the original question. */
export function dialogueQuestionSql(ownOnly: boolean, sources: string): string {
	return `(SELECT tc.message_id FROM narrator_questions q
		JOIN narrator_tool_calls tc ON tc.id = q.tool_call_id AND tc.narrator_id = q.narrator_id
		WHERE q.id = coalesce(
			(SELECT question_id FROM narrator_question_events WHERE message_id = m.id),
			(SELECT id FROM narrator_questions WHERE answer_message_id = m.id LIMIT 1))
		AND q.narrator_id IN (${sources}) AND tc.tool_name IN (${DIALOGUE_TOOLS})
		AND EXISTS (SELECT 1 FROM ${dialogueRefScope(ownOnly)} AND r.message_id = tc.message_id)
		LIMIT 1)`;
}
