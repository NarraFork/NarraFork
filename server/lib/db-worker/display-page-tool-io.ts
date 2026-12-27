import { isCanvasToolName } from "../../../shared/gen-ui-tool-policy";
import { legacyClearedToolOutputSql } from "../../../shared/narrator-blocks/retention";
import {
	TOOL_IO_BUDGETS,
	type TruncatedLeaf,
} from "../../../shared/pretext-layout/tool-io-projection";
import { SUBAGENT_SUMMARY_INPUT_KEYS } from "../../../shared/subagent-tool-summary";
import {
	measureModelJsonShape,
	ModelJsonBudgetError,
} from "../../services/agent-runtime/model-history-json";
import { TOOL_OUTPUT_SIDE_ALIAS } from "../tool-output-sql";
import { PRESERVE_ALL, PRESERVE_INPUT } from "./display-page-projection";
import { DISPLAY_PAGE_LIMITS } from "./display-page-protocol";
import { TOOL_DETAIL_PAYLOAD_BYTE_LIMIT } from "./tool-detail-selection";

// Fixed per field, never a share of the current page's remaining budget. Structured cards
// (including the two possible spec://tasks.json writers) have room for their complete input.
const FIELD_BYTES = 64 * 1024;
const CARD_BYTES = 512 * 1024;
const PREFIX_CHARS = TOOL_IO_BUDGETS.leaf + 256;
const CARD_INPUT = new Set([...PRESERVE_ALL, ...PRESERVE_INPUT, "Write", "Edit"]);
const CARD_OUTPUT = new Set([
	...CARD_INPUT,
	"StructSed",
	"Await",
	"Recall",
	"WebSearch",
	"KnowledgeSearch",
	"ShareFile",
	"WebFetch",
]);

type IoField = "inputJson" | "outputJson";

/**
 * The preflight and SELECT must take the same branch on the same snapshot.
 * Put the size check inside the output subquery, directly on the column, so
 * neither engine has to transfer a full result just to determine its cost.
 */
export function boundedToolColumnSql(
	alias: string,
	column: "input_json" | "output_json",
	backend: "sqlite" | "postgres",
	/** Instead of the page's own limits, for rows of which a page can have many. */
	own?: { fieldBytes: number; prefixChars: number },
): { selection: string; storedBytes: string } {
	const input = column === "input_json";
	const field: IoField = input ? "inputJson" : "outputJson";
	const cardNames = [...(input ? CARD_INPUT : CARD_OUTPUT)].map((name) => `'${name}'`).join(",");
	const prefixChars = own?.prefixChars ?? PREFIX_CHARS;
	const limit = own
		? `${own.fieldBytes}`
		: `(CASE WHEN ${alias}.tool_name IN (${cardNames}) THEN ${CARD_BYTES} ELSE ${FIELD_BYTES} END)`;
	const text = (c: string) => (backend === "postgres" ? `${c}::text` : c);
	const size = (c: string) => `octet_length(${text(c)})`;
	const output = (project: (c: string) => string) => {
		const side = TOOL_OUTPUT_SIDE_ALIAS;
		return `(SELECT ${project(`${side}.output_json`)} FROM narrator_tool_outputs ${side} WHERE ${side}.tool_call_id = ${alias}.id)`;
	};
	const effective = (project: (c: string) => string) =>
		input ? project(`${alias}.input_json`) : output(project);
	// substr counts Unicode scalars, not bytes. Charge up to four bytes per scalar, plus
	// the original byte count (at most ten decimal digits) returned only to this worker.
	// Do not even substr above the detail ceiling: SQLite may materialize its argument.
	const project = (charge: boolean) =>
		effective(
			(c) => `CASE
		WHEN ${size(c)} > ${TOOL_DETAIL_PAYLOAD_BYTE_LIMIT} THEN ${charge ? "0" : "''"}
		WHEN ${size(c)} > ${limit} THEN ${charge ? prefixChars * 4 : `substr(${text(c)},1,${prefixChars})`}
		ELSE ${charge ? size(c) : text(c)} END`,
		);
	let value = project(false);
	let charged = project(true);
	if (input) {
		// Retention may have kept an input for file replay. Suppress it at the SQL boundary
		// even for old markers that have not yet acquired the output_cleared flag.
		const legacy = output(legacyClearedToolOutputSql);
		value = `CASE WHEN ${alias}.output_cleared OR ${legacy} THEN NULL ELSE ${value} END`;
		// A legacy marker can only lower this bound; keep the preflight header-only.
		charged = `CASE WHEN ${alias}.output_cleared THEN 0 ELSE ${charged} END`;
	}
	return {
		selection: `${value} AS "${field}", ${effective(size)} AS "_${field}Bytes"`,
		storedBytes: `(10 + coalesce(${charged},0))`,
	};
}

const INPUT_TEXT_KEYS = new Set<string>([
	...SUBAGENT_SUMMARY_INPUT_KEYS,
	"filePath",
	"content",
	"old_string",
	"new_string",
	"prompt",
	"task",
	"message",
	"plan",
]);

/** Only decode one JSON string token. Never expose raw escapes, a partial escape or the
 * following properties (notably _metadata, _images and _media) as part of its text. */
function stringHead(raw: string): { text: string; next?: string } | undefined {
	const token = /^"(?:[^"\\]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*/.exec(raw)?.[0];
	if (!token) return;
	try {
		const text: string = JSON.parse(`${token}"`);
		return {
			text,
			next: raw[token.length] === '"' ? raw.slice(token.length + 1).trimStart() : undefined,
		};
	} catch {
		return;
	}
}

function preview(
	field: IoField,
	toolName: string,
	raw: string,
	bytes: number,
	ioBudget: number,
): Record<string, unknown> | TruncatedLeaf {
	// The exact leaf character count is unavailable for a SQL prefix. Use the byte count
	// of the omitted payload, not a guessed character count from the prefix or a stale row.
	const leaf = (text = ""): TruncatedLeaf => ({
		_truncated: true,
		preview: text.slice(0, ioBudget).replace(/[\uD800-\uDBFF]$/, ""),
		fullLength: bytes,
	});
	const start = raw.trimStart();
	if (start.startsWith('"')) return leaf(stringHead(start)?.text);
	if (field === "outputJson") {
		// encodeToolOutput writes _text first. Never search inside an arbitrary object:
		// a nested _text could be private metadata, not a user-visible result.
		const header = /^\{\s*"_text"\s*:\s*/.exec(start);
		if (!header) return leaf();
		const value = stringHead(start.slice(header[0].length));
		// A closed text token is complete, even when metadata beyond it is
		// omitted. Do not reserve a tall text viewport for a short result.
		if (value?.next !== undefined && value.text.length <= ioBudget)
			return { _text: value.text, _omitted: leaf() };
		return { _text: leaf(value?.text) };
	}
	// Never turn incomplete Canvas source/path into a runnable card.
	if (isCanvasToolName(toolName) || !start.startsWith("{")) return leaf();
	const fields: Record<string, unknown> = {};
	let rest = start.slice(1).trimStart();
	// Only flat top-level fields, in storage order. Stop at any unrecognized grammar;
	// never search for keys inside an escaped string or a nested object.
	for (let n = 0; n < 32; n++) {
		const property = /^"([\w-]+)"\s*:\s*/.exec(rest);
		if (!property) break;
		const key = property[1];
		rest = rest.slice(property[0].length);
		const value = stringHead(rest);
		if (value) {
			if (INPUT_TEXT_KEYS.has(key)) {
				if (value.next === undefined || value.text.length > ioBudget)
					return { ...fields, [key]: leaf(value.text) };
				fields[key] = value.text;
			}
			if (value.next === undefined) break;
			rest = value.next;
		} else {
			const scalar = /^(?:true|false|null|-?\d+)\s*/.exec(rest);
			if (!scalar) break;
			rest = rest.slice(scalar[0].length);
		}
		if (!rest.startsWith(",")) break;
		rest = rest.slice(1).trimStart();
	}
	return Object.keys(fields).length ? { ...fields, _omitted: leaf() } : leaf();
}

/** Return undefined only if the full field may enter the normal page budget + JSON parser. */
export function boundedToolPreview(
	row: Record<string, unknown>,
	field: IoField,
	raw: string,
	ioBudget: number,
): Record<string, unknown> | TruncatedLeaf | undefined {
	const bytes = row[`_${field}Bytes`] as number;
	const name = row.toolName as string;
	if (bytes === Buffer.byteLength(raw)) {
		try {
			// Separate guard per field, BEFORE the page reservation. In particular, a dense
			// array must neither poison the page accumulator nor silently lose everything
			// past projectToolIO's 200th entry without a load-full marker.
			const preserve =
				PRESERVE_ALL.has(name) || (field === "inputJson" && PRESERVE_INPUT.has(name));
			measureModelJsonShape(raw, {
				maxBytes: 256 * 1024,
				maxContainerSlots: preserve
					? DISPLAY_PAGE_LIMITS.maxContainerSlots
					: TOOL_IO_BUDGETS.maxArrayElements,
			});
			return;
		} catch (error) {
			if (!(error instanceof ModelJsonBudgetError)) throw error;
		}
	}
	return preview(field, name, raw.slice(0, PREFIX_CHARS), bytes, ioBudget);
}
