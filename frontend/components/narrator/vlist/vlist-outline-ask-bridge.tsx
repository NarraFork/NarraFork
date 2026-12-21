import { OutlineQuestionsForm } from "@frontend/components/outline/OutlineQuestions";
import { REMOTE_BUILD } from "@frontend/lib/build-target";
import { type ReactNode, useMemo } from "react";
import type { MeasuredToolCall } from "./measure/measure-tool-call";
import {
	ownsQuestionSlot,
	permissionHostData,
	toolUseIdFromSpecKey,
} from "./vlist-permission-match";
import type { VListItem } from "./vlist-pipeline";
import type { VListToolMeta } from "./vlist-tool-meta";

/**
 * Independent of permissions: Ask has already succeeded and its form is ordinary,
 * collapsible card detail. Public transcripts never opt into private question APIs.
 * Only mounted rows fetch. Loading, success and error replace the snapshot inside
 * the same measured question frame in RenderToolCall; none can reflow the list.
 */
export function useOutlineAskSlots({
	renderItems,
	tools,
	enabled = false,
}: {
	renderItems: readonly VListItem[];
	tools: ReadonlyMap<string, VListToolMeta>;
	enabled?: boolean;
}): ReadonlyMap<string, ReactNode> {
	return useMemo(() => {
		const slots = new Map<string, ReactNode>();
		if (REMOTE_BUILD || !enabled) return slots;
		for (const item of renderItems) {
			if (item?.spec.kind !== "tool-call") continue;
			if (!(item.measured as MeasuredToolCall).effectiveOpened) continue;
			const toolUseId =
				permissionHostData(item.spec.data).toolUseId ?? toolUseIdFromSpecKey(item.spec.key);
			const meta = toolUseId ? tools.get(toolUseId) : undefined;
			if (!ownsQuestionSlot(item.spec.data, meta)) continue;
			const source = meta?.outlineAsk;
			if (!source) continue;
			const blockId = source.questionRootIds[0];
			if (!blockId) continue;
			slots.set(
				item.spec.key,
				<OutlineQuestionsForm
					blockId={blockId}
					questionRootIds={source.questionRootIds}
					questionIds={source.questionIds}
					showOpenLink
				/>,
			);
		}
		return slots;
	}, [renderItems, tools, enabled]);
}
