import { useEffect, useRef } from "react";
import { ConfirmDialogProvider } from "../../common/ConfirmDialogProvider";
import { RenderLodCtx } from "../lod/RenderLodCtx";
import { messageJumpTarget, type MessageListHandle } from "../message/message-list-handle";
import type { NarratorPanelProps } from "../narrator-panel-types";
import { useNarratorPanelVisible } from "../narrator-panel-visibility";
import { SessionQuestionInbox } from "../question/SessionQuestionInbox";
import { useSessionAttentionDock } from "../question/useSessionAttentionDock";
import { PretextExactMessageList } from "../vlist/PretextExactMessageList";
import { useNarratorDockContext } from "./NarratorDockContext";

/** The real chat unmounts its bar when hidden, not just the editor inside the bar. */
export function NarratorPanel({
	narratorId,
	highlightMessageId,
	highlightToolCallId,
	highlightRequestId,
}: NarratorPanelProps) {
	const { open, visible } = useSessionAttentionDock(narratorId);
	const chatVisible = useNarratorPanelVisible();
	const register = useNarratorDockContext()?.registerScrollToMessage;
	const list = useRef<MessageListHandle>(null);
	useEffect(
		() =>
			register?.((id, options) => {
				void list.current?.scrollToMessageTarget(messageJumpTarget(id, options));
			}),
		[register],
	);
	const scenario = new URLSearchParams(location.search);
	const transcript =
		scenario.has("transcript") && narratorId === (scenario.has("child") ? "child" : "main");
	return (
		<main
			data-narrator-panel={narratorId}
			style={{ height: "100%", display: "flex", flexDirection: "column" }}
		>
			{transcript && (
				<div style={{ flex: 1, minHeight: 0 }}>
					<RenderLodCtx value={{ lod: 1, interactive: true }}>
						<ConfirmDialogProvider>
							<PretextExactMessageList
								ref={list}
								narratorId={narratorId}
								highlightMessageId={highlightMessageId}
								highlightToolCallId={highlightToolCallId}
								highlightRequestId={highlightRequestId}
								permCb={{
									asyncQuestionsEnabled: true,
									pendingPermissions: [],
									pendingPermission: null,
									onPermissionDecision: () => {},
									onQuestionSubmit: async () => ({ ok: true }),
									onQuestionReflect: async () => ({ ok: true }),
									onQuestionDeny: async () => ({ ok: true }),
								}}
							/>
						</ConfirmDialogProvider>
					</RenderLodCtx>
				</div>
			)}
			<button onClick={open ?? undefined} data-open={narratorId} data-visible={visible}>
				Open
			</button>
			{chatVisible && <SessionQuestionInbox narratorId={narratorId} mobile={false} />}
		</main>
	);
}
