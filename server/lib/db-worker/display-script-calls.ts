import { NESTED_CALL_TOOL_USE_PREFIX } from "../../../shared/nested-tool-call";
import type { NarratorDisplayMessage } from "./display-page-protocol";
import { type DisplayWindow, ROW_OVERHEAD } from "./display-window";

/**
 * The calls scripts made (shared/nested-tool-call.ts), read with the messages of a page.
 *
 * One script can make hundreds. They are shown in the script's place, so they must not be
 * what makes its message too large to show: a message brings its newest calls up to a limit,
 * the start of each input and result, and how many are left out. A card that is opened reads
 * its whole call, as any card with a cut payload does.
 */
const MAX_CALLS = 200;
const MAX_BYTES = 768 * 1024;

/** `boundedToolColumnSql` limits for these rows. */
export const SCRIPT_CALL_IO = { fieldBytes: 4096, prefixChars: 512 };

export type ScriptCallHead = {
	id: string;
	messageId: string;
	/** Ledger row of the script that made the call. */
	scriptId: string | null;
	bytes: number;
};

/** The calls of the listed messages, newest first. SQLite and PostgreSQL. */
export function scriptCallHeadsSql(placeholders: string, bytes: string, limit: number): string {
	const { length } = NESTED_CALL_TOOL_USE_PREFIX;
	return `SELECT tc.id AS id, tc.message_id AS "messageId", (${bytes}) AS bytes, (
			SELECT script_segment.source_tool_call_id FROM file_change_execution_segments own_segment
			JOIN file_change_execution_segments script_segment ON script_segment.id = own_segment.parent_segment_id
			WHERE own_segment.id = tc.execution_segment_id
		) AS "scriptId"
		FROM narrator_tool_calls tc
		WHERE tc.message_id IN (${placeholders}) AND tc.is_internal
			AND substr(tc.tool_use_id, 1, ${length}) = '${NESTED_CALL_TOOL_USE_PREFIX}'
		ORDER BY tc.created_at DESC, tc.id DESC LIMIT ${limit}`;
}

export class ScriptCalls {
	private readonly scriptOf = new Map<string, string>();
	private readonly messageOf = new Map<string, string>();
	private readonly omitted = new Map<string, number>();
	private readonly used = new Map<string, { calls: number; bytes: number }>();

	/** In the order of `scriptCallHeadsSql`. */
	add({ id, messageId, scriptId, bytes }: ScriptCallHead, window: DisplayWindow): void {
		if (!scriptId) return;
		const used = this.used.get(messageId) ?? { calls: 0, bytes: 0 };
		this.used.set(messageId, used);
		used.calls++;
		used.bytes += bytes + ROW_OVERHEAD;
		if (used.calls > MAX_CALLS || used.bytes > MAX_BYTES) {
			this.omitted.set(scriptId, (this.omitted.get(scriptId) ?? 0) + 1);
			return;
		}
		this.scriptOf.set(id, scriptId);
		this.messageOf.set(id, messageId);
		window.add(messageId, bytes, true);
	}

	/** Ids to read, for the messages the page kept. */
	idsIn(messages: ReadonlyMap<string, unknown>): string[] {
		return [...this.messageOf].flatMap(([id, messageId]) => (messages.has(messageId) ? id : []));
	}

	/** After the rows are read: which script made each, and what is left out. */
	mark(messages: Iterable<NarratorDisplayMessage>): void {
		for (const { toolCalls } of messages)
			for (const call of toolCalls) {
				const scriptId = this.scriptOf.get(call.id);
				if (scriptId) call.scriptToolCallId = scriptId;
				const omitted = this.omitted.get(call.id);
				if (omitted) call.scriptCallsOmitted = omitted;
			}
	}
}
