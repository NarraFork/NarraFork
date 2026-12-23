import { useAttentionAuth } from "@frontend/hooks/useHumanAttention";
import { useNarratorDockContext } from "../dock/NarratorDockContext";
import { useEditorPanelVisible, useNarratorPanelVisible } from "../narrator-panel-visibility";
import { useSessionAttentionQueue } from "./session-attention-queue";
import { SessionAttentionView } from "./SessionQuestionInbox";
import classes from "./SessionQuestionInbox.module.css";

/** Dock owns the header, placement, visibility and lifetime, never a copy of the form. */
export function SessionAttentionPanel({ narratorId }: { narratorId: string }) {
	const auth = useAttentionAuth();
	const visible = useNarratorPanelVisible();
	const reading = useEditorPanelVisible();
	const dock = useNarratorDockContext();
	const queue = useSessionAttentionQueue(narratorId, reading && !!auth.userId);
	if (!visible || !auth.userId || !narratorId) return null;
	return (
		<div className={classes.panel} data-session-attention-panel>
			<SessionAttentionView
				panel
				queue={queue}
				onLocate={
					dock?.openSubagentPanel
						? (messageId, toolCallId) => dock.openSubagentPanel?.(narratorId, messageId, toolCallId)
						: undefined
				}
			/>
		</div>
	);
}
