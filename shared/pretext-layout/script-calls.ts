/**
 * How the calls a script made (shared/nested-tool-call.ts) join a tool run.
 *
 * They are ordinary items after the script's own item, so every level of detail, the
 * morph between levels, details and approvals work as for any other call. One thing is
 * added: a script can make hundreds of calls, so a stretch of calls of one tool stands
 * as one line until the reader opens it. The most detailed level shows every call.
 */
import type { RenderLod } from "./prepared-block";
import { BARE_ROW_GAP, BARE_ROW_ICON } from "./row-metrics";

/** One step to the right: a call's icon stands under its script's name. */
export const SCRIPT_CALL_INDENT = BARE_ROW_ICON + BARE_ROW_GAP;

/** Fewer than this many calls of one tool in a row are shown one by one. */
export const SCRIPT_GROUP_MIN = 4;

interface ScriptCallItem {
	inScript?: boolean;
	isSubagent?: boolean;
	tc: { toolName: string; toolUseId?: string };
}

export type ScriptRunEntry<T> =
	{ item: T; depth: number } | { group: readonly T[]; key: string; open: boolean };

/** Key of the line that stands for a stretch of calls, from the first of them. */
export function scriptGroupKey(first: ScriptCallItem): string {
	return `script-group-${first.tc.toolUseId}`;
}

export function groupScriptCalls<T extends ScriptCallItem>(
	items: readonly T[],
	options: {
		lod: RenderLod;
		isOpen: (key: string) => boolean;
		/** Calls that stand on their own, such as one waiting for approval. */
		isPinned: (item: T) => boolean;
	},
): ScriptRunEntry<T>[] {
	const entries: ScriptRunEntry<T>[] = [];
	for (let start = 0; start < items.length;) {
		const first = items[start];
		let end = start + 1;
		if (first.inScript && options.lod < 5 && !first.isSubagent && !options.isPinned(first)) {
			while (
				end < items.length &&
				items[end].inScript &&
				items[end].tc.toolName === first.tc.toolName &&
				!options.isPinned(items[end])
			)
				end++;
		}
		const run = items.slice(start, end);
		start = end;
		if (run.length < SCRIPT_GROUP_MIN) {
			for (const item of run) entries.push({ item, depth: item.inScript ? 1 : 0 });
			continue;
		}
		const key = scriptGroupKey(first);
		const open = options.isOpen(key);
		entries.push({ group: run, key, open });
		if (open) for (const item of run) entries.push({ item, depth: 2 });
	}
	return entries;
}
