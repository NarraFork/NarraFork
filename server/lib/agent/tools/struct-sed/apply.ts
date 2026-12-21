/**
 * Text transforms behind StructSed: applying one command and building bounded excerpts.
 * Card diffs and statistics run separately in the shared diff worker.
 *
 * Nothing here touches IO or the tool context, so it is unit-tested directly and shared by
 * both the dry-run preview and the applied write.
 */

import {
	appendAfter,
	deleteRange,
	EditOpError,
	insertBefore,
	type LineRange,
	type MovePlacement,
	relocateRange,
	replaceRange,
	substituteInRange,
} from "../../structural/edit-ops";
import { normalizeLineEndings } from "../encoding";
import { type Command, MAX_PREVIEW_LINES } from "./commands";

/** Apply the command to LF-normalized text. Throws `EditOpError` on an invalid request. */
export function applyCommand(
	command: Command,
	text: string,
	range: LineRange,
	args: {
		content?: string;
		pattern?: string;
		replacement?: string;
		flags?: string;
		/** Resolved destination for copy/move; absent means end of file. */
		anchor?: LineRange;
		placement?: MovePlacement;
	},
): { text: string; replacements?: number } {
	switch (command) {
		case "delete":
			return { text: deleteRange(text, range) };
		case "copy":
		case "move":
			return {
				text: relocateRange(text, range, {
					...(args.anchor ? { anchor: args.anchor } : {}),
					placement: args.placement ?? "after",
					removeSource: command === "move",
				}),
			};
		case "replace": {
			if (typeof args.content !== "string") {
				throw new EditOpError("command=replace requires `content`.");
			}
			return { text: replaceRange(text, range, normalizeLineEndings(args.content)) };
		}
		case "insert": {
			if (typeof args.content !== "string") {
				throw new EditOpError("command=insert requires `content`.");
			}
			return { text: insertBefore(text, range, normalizeLineEndings(args.content)) };
		}
		case "append": {
			if (typeof args.content !== "string") {
				throw new EditOpError("command=append requires `content`.");
			}
			return { text: appendAfter(text, range, normalizeLineEndings(args.content)) };
		}
		case "substitute": {
			if (typeof args.pattern !== "string" || !args.pattern) {
				throw new EditOpError("command=substitute requires `pattern`.");
			}
			if (typeof args.replacement !== "string") {
				throw new EditOpError("command=substitute requires `replacement`.");
			}
			const result = substituteInRange(text, range, args.pattern, args.replacement, {
				...(args.flags ? { flags: args.flags } : {}),
			});
			return { text: result.text, replacements: result.replacements };
		}
	}
}

/** A bounded excerpt of the changed region, so a preview cannot flood the context. */
export function previewRegion(text: string, range: LineRange): string {
	const lines = normalizeLineEndings(text).split("\n");
	const start = Math.max(1, range.startLine);
	const end = Math.min(lines.length, range.endLine);
	const shown = lines.slice(start - 1, Math.min(end, start - 1 + MAX_PREVIEW_LINES));
	const numbered = shown.map(
		(line: string, i: number) => `${String(start + i).padStart(6)}│${line}`,
	);
	const omitted = end - start + 1 - shown.length;
	if (omitted > 0) numbered.push(`       … ${omitted} more line${omitted === 1 ? "" : "s"}`);
	return numbered.join("\n");
}
