import type { narratorMessages } from "../../db/schema";

export type RefMessageInput = typeof narratorMessages.$inferInsert;
export type RefMessage = typeof narratorMessages.$inferSelect & { seq: number };
export type RefCursor = { seq: number; id: string };
/** A paged copy is a bounded window, not a whole narrator fork lifecycle. */
export type RefCopyCursor = RefCursor & {
	sourceStructureVersion: number;
	targetStructureVersion: number;
};
export interface RefOperationOptions {
	signal?: AbortSignal;
	/**
	 * Default true. False allocates the message + ref/seq without bumping
	 * `messageVersion` — used by empty partial-assistant shells that must not
	 * enter the client document until real content is appended.
	 */
	bumpMessageVersion?: boolean;
	/** An initial assignment recorded with the first user message; never schedules a turn. */
	messageTask?: { senderId: string; text: string };
	/** Tool-loading state committed in the same transaction as the notice and ref. */
	enabledTools?: string[];
}

/** `provider:model` of a reply row, whose model may or may not carry the prefix already. */
export function servedBinding(
	row: { provider: string | null; model: string | null } | undefined,
): string | undefined {
	if (!row?.provider) return undefined;
	const { provider, model } = row;
	if (!model) return provider;
	return model.startsWith(`${provider}:`) ? model : `${provider}:${model}`;
}

/** Networked domain port. All results are Promises; no SQLite transaction handles cross it. */
export interface NarratorMessageRefsPort {
	/** Latest own assistant source (`provider:model`) after the last compact; inherited fork
	 * replies do not count. */
	lastServedProvider(
		narratorId: string,
		options?: RefOperationOptions,
	): Promise<string | undefined>;
	creator(userId: string): Promise<{
		id: string;
		username: string;
		avatarColor: string | null;
		avatarImageId: string | null;
	} | null>;
	append(message: RefMessageInput, options?: RefOperationOptions): Promise<RefMessage>;
	insertBefore(
		message: RefMessageInput,
		beforeMessageId: string,
		options?: RefOperationOptions,
	): Promise<RefMessage>;
	copyRefs(
		input: {
			sourceId: string;
			targetId: string;
			fromSeq: number;
			untilSeq: number;
			cursor?: RefCopyCursor;
			limit?: number;
		},
		options?: RefOperationOptions,
	): Promise<{ copied: number; nextSeq: number; nextCursor: RefCopyCursor | null }>;
	page(
		narratorId: string,
		cursor?: RefCursor,
		limit?: number,
		options?: RefOperationOptions,
	): Promise<{
		rows: { id: string; messageId: string; seq: number; role: string; createdAt: string }[];
		nextCursor: RefCursor | null;
	}>;
}
