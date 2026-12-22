import { KitNoticeBar } from "@frontend/components/gen-ui/KitNoticeBar";
import { humanAttentionListKey } from "@frontend/hooks/useHumanAttention";
import { GEN_UI_TOOL_NAME } from "@shared/gen-ui-tool-policy";
import type { HumanAttentionItem } from "@shared/human-attention";
import { useQueryClient } from "@tanstack/react-query";

/** Always intercept this namespace before trying the generic permission detail or action. */
export function isSessionKitAttention(item: HumanAttentionItem) {
	return item.id.startsWith("kit:");
}

export function SessionKitAttention({
	item,
	onDecided,
	onBusyChange,
}: {
	item: HumanAttentionItem;
	onDecided?: () => void;
	onBusyChange?: (busy: boolean) => void;
}) {
	const client = useQueryClient();
	if (
		!item.canAct ||
		!item.requestId ||
		item.id !== `kit:${item.requestId}` ||
		item.source !== "permission" ||
		item.kind !== "permission" ||
		item.toolName !== GEN_UI_TOOL_NAME
	)
		return null;
	return (
		<div style={{ minWidth: 0 }}>
			<KitNoticeBar
				key={JSON.stringify([item.narratorId, item.requestId])}
				narratorId={item.narratorId}
				requestId={item.requestId}
				onDecided={onDecided}
				onBusyChange={onBusyChange}
				onUnavailable={() => {
					// A stale summary is not proof that this user made a decision.
					void client.invalidateQueries({ queryKey: [...humanAttentionListKey, item.narratorId] });
				}}
			/>
		</div>
	);
}
