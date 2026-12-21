/** Persisted values, not a second sender-identity or permission model. */
export const RECALL_ROLES = ["user", "assistant", "system", "sys", "disp"] as const;
export type RecallRole = (typeof RECALL_ROLES)[number];
export const RECALL_ORIGINS = ["user", "assistant", "system", "unknown"] as const;
export type RecallOrigin = (typeof RECALL_ORIGINS)[number];
export const RECALL_SENDER_KINDS = ["human", "agent", "system"] as const;
export type RecallSenderKind = (typeof RECALL_SENDER_KINDS)[number];
export const RECALL_TOOL_STATUSES = [
	"initializing",
	"pending",
	"running",
	"success",
	"fail",
] as const;
export type RecallToolStatus = (typeof RECALL_TOOL_STATUSES)[number];
export const RECALL_CONVERSATION_SCOPES = ["all", "project", "subagents"] as const;
export type RecallConversationScope = (typeof RECALL_CONVERSATION_SCOPES)[number];
export const RECALL_CONVERSATION_SORTS = ["recent_activity", "created"] as const;
export type RecallConversationSort = (typeof RECALL_CONVERSATION_SORTS)[number];
export const RECALL_SEARCH_GROUP_BY = ["none", "conversation"] as const;
export type RecallSearchGroupBy = (typeof RECALL_SEARCH_GROUP_BY)[number];
export const RECALL_SEARCH_SORTS = ["relevance", "newest", "oldest"] as const;
export type RecallSort = (typeof RECALL_SEARCH_SORTS)[number];
export const RECALL_DIRECTIONS = ["older", "newer", "around"] as const;
export type RecallDirection = (typeof RECALL_DIRECTIONS)[number];
export const RECALL_TOOL_PARTS = ["both", "input", "output"] as const;

export const RECALL_LIMITS = {
	queries: 10,
	queryChars: 512,
	defaultResults: 20,
	maxResults: 50,
	previewChars: 500,
	defaultPageChars: 8000,
	maxPageChars: 20000,
	maxBatchIds: 5,
	maxNarratorIds: 20,
	maxToolNames: 20,
	maxSenderIds: 20,
	maxOverviewParticipants: 25,
	maxOverviewTools: 30,
	maxOverviewAnchors: 20,
	maxOverviewSubagents: 20,
} as const;

export interface RecallSender {
	kind: RecallSenderKind;
	id?: string;
	name?: string;
}

export interface RecallFilters {
	roles?: readonly RecallRole[];
	/** NULL is unknown, never silently promoted to confirmed human authorship. */
	origins?: readonly RecallOrigin[];
	senderKinds?: readonly RecallSenderKind[];
	senderIds?: readonly string[];
	createdFrom?: string;
	createdTo?: string;
}

export interface RecallCursor {
	seq: number;
	messageId: string;
}

export interface RecallConversationOptions extends RecallFilters {
	direction?: RecallDirection;
	/** Exact exclusive boundary; legacy numbers exclude the whole sequence. */
	cursor?: RecallCursor | number;
	includeToolCalls?: boolean;
	toolNames?: readonly string[];
	onlyWithTools?: boolean;
}

export interface RecallPagination {
	hasOlder: boolean;
	hasNewer: boolean;
	olderCursor: RecallCursor | null;
	newerCursor: RecallCursor | null;
}

/** All offsets and counts below use Unicode code points, not UTF-16 code units. */
export interface RecallTextPage {
	text: string;
	offset: number;
	totalChars: number;
	hasMore: boolean;
	nextOffset: number | null;
}

export interface RecallMessageInput {
	narratorId: string;
	messageId: string;
	offset: number;
	maxChars: number;
}
export interface RecallMessagePage extends RecallTextPage {
	messageId: string;
	narratorId: string;
	narratorTitle: string | null;
	role: string;
	origin: string | null;
	sender?: RecallSender;
	createdAt: string;
	seq: number;
	bodyRevision: number;
	/** Non-text bodies are described, never fabricated as original text or attachment bytes. */
	omittedBlocks?: readonly string[];
	toolCalls?: {
		toolUseId: string;
		toolName: string;
		status: string;
		summary: string;
	}[];
}

export interface RecallToolCallPageInput {
	toolCallId: string;
	/** null means a global lookup, after the existing cross-narrator permission check. */
	narratorId: string | null;
	part: (typeof RECALL_TOOL_PARTS)[number];
	offset: number;
	maxChars: number;
}

export interface RecallToolCallCursor {
	createdAt: string;
	id: string;
}

export interface RecallToolCallListInput {
	narratorId: string;
	toolNames?: readonly string[];
	toolStatuses?: readonly RecallToolStatus[];
	path?: string;
	query?: string;
	createdFrom?: string;
	createdTo?: string;
	limit: number;
	cursor?: RecallToolCallCursor;
}

export interface RecallToolCallListItem {
	id: string;
	toolUseId: string;
	toolName: string;
	status: string;
	messageId: string;
	seq: number;
	createdAt: string;
	durationMs: number | null;
	summary: string;
	filePath: string | null;
	errorMessage: string | null;
	inputChars: number;
	outputChars: number;
}

export interface RecallToolCallListResult {
	narrator: { id: string; title: string | null; model: string | null } | null;
	items: RecallToolCallListItem[];
	hasMore: boolean;
	nextCursor: RecallToolCallCursor | null;
}

export interface RecallOverviewInput {
	narratorId: string;
}

export interface RecallOverviewParticipant {
	kind: RecallSenderKind;
	id: string | null;
	name: string | null;
	messageCount: number;
	lastMessageAt: string | null;
}

export interface RecallOverviewToolStat {
	toolName: string;
	total: number;
	failed: number;
}

export interface RecallOverviewAnchor {
	kind: "compact" | "ask_user_question" | "commit";
	messageId: string;
	seq: number;
	createdAt: string;
	summary: string;
	toolUseId?: string;
}

export interface RecallOverviewSubagent {
	narratorId: string;
	title: string | null;
	subagentType: string | null;
	status: string;
	createdAt: string;
	lastMessageAt: string | null;
	messageCount: number;
}

export interface RecallOverviewResult {
	narrator: {
		id: string;
		title: string | null;
		model: string | null;
		type: string;
		status: string;
		createdAt: string;
		parentNarratorId: string | null;
		forkedFromMessageId: string | null;
	} | null;
	messageCount: number;
	firstMessageAt: string | null;
	lastMessageAt: string | null;
	participants: RecallOverviewParticipant[];
	toolStats: RecallOverviewToolStat[];
	anchors: RecallOverviewAnchor[];
	subagents: RecallOverviewSubagent[];
}
