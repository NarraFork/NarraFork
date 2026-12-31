/** A task belongs to the two sessions that exchanged its source message, not their team. */
export interface AgentMessageTaskSummary {
	sourceMessageId: string;
	direction: "received" | "sent";
	peerId: string;
	text: string;
	/** `text` is a preview cut by the list read; the stored assignment is longer. */
	textTruncated: boolean;
	receiptMessageId: string | null;
	createdAt: string;
}

export interface AgentMessageTaskPage {
	tasks: AgentMessageTaskSummary[];
	nextCursor: string | null;
}

/** Injection sources of the system's own notices about a task without a receipt. */
export type AgentDispatchNoticeSource =
	"dispatch_reminder" | "dispatch_stopped" | "dispatch_undelivered";
