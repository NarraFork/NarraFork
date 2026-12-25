/**
 * Text helpers behind StructSed: naming what one command does and building bounded excerpts.
 * Card diffs and statistics run separately in the shared diff worker.
 *
 * Nothing here touches IO or the tool context, so it is unit-tested directly and shared by
 * both the dry-run preview and the applied write.
 */

import { type BatchEdit, EditOpError, type LineRange } from "../../structural/edit-ops";
import { normalizeLineEndings } from "../encoding";
import { MAX_PREVIEW_LINES } from "./commands";
import type { ValidatedSpec } from "./resolve";

/** What a validated operation does, once its destination is resolved. */
export function toBatchEdit(spec: ValidatedSpec, anchor: LineRange | undefined): BatchEdit {
	const { command } = spec;
	const missing = (field: string) =>
		new EditOpError(
			`Operation ${spec.index} (${command}) failed: command=${command} requires \`${field}\`.`,
		);
	switch (command) {
		case "delete":
			return { command };
		case "copy":
		case "move":
			return { command, ...(anchor ? { anchor } : {}), placement: spec.placement };
		case "replace":
		case "insert":
		case "append":
			if (typeof spec.content !== "string") throw missing("content");
			return { command, content: normalizeLineEndings(spec.content) };
		case "substitute":
			if (!spec.pattern) throw missing("pattern");
			if (spec.replacement === undefined) throw missing("replacement");
			return {
				command,
				pattern: spec.pattern,
				replacement: spec.replacement,
				...(spec.flags ? { flags: spec.flags } : {}),
			};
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
