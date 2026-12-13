/** A task belongs to the two sessions that exchanged its source message, not their team. */
export interface AgentMessageTaskSummary {
	sourceMessageId: string;
	direction: "received" | "sent";
	peerId: string;
	text: string;
	receiptMessageId: string | null;
	createdAt: string;
}

export interface AgentMessageTaskPage {
	tasks: AgentMessageTaskSummary[];
	nextCursor: string | null;
}
