import { useEffect, useState, useSyncExternalStore } from "react";
import type { MessageListTailMeta } from "./message-list-handle";

/**
 * message-list-tail-store.ts — the message list's tail summary, outside the panel's state.
 *
 * The summary changes with every message (its last id, its context usage). As panel state that
 * rendered the whole narrator panel for each one. Here a reader selects only the fact it needs
 * and renders when that fact changes; an action that needs the newest id reads it on click.
 */

const EMPTY_TAIL: MessageListTailMeta = { lastRealMessage: null };

export interface MessageListTailStore {
	get: () => MessageListTailMeta;
	set: (meta: MessageListTailMeta) => void;
	reset: () => void;
	subscribe: (listener: () => void) => () => void;
}

export function createMessageListTailStore(): MessageListTailStore {
	let current = EMPTY_TAIL;
	const listeners = new Set<() => void>();
	const set = (meta: MessageListTailMeta) => {
		if (meta === current) return;
		current = meta;
		for (const listener of [...listeners]) listener();
	};
	return {
		get: () => current,
		set,
		reset: () => set(EMPTY_TAIL),
		subscribe: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}

/** One store per panel, emptied when the panel is reused for another narrator. */
export function useMessageListTailStore(narratorId: string): MessageListTailStore {
	const [store] = useState(createMessageListTailStore);
	// intentional reset on narratorId change
	useEffect(() => store.reset(), [store, narratorId]);
	return store;
}

/** `select` must return a primitive: the reader renders when the returned value changes. */
export function useMessageListTail<T extends string | number | boolean | null | undefined>(
	store: MessageListTailStore,
	select: (meta: MessageListTailMeta) => T,
): T {
	const read = () => select(store.get());
	return useSyncExternalStore(store.subscribe, read, read);
}

/** The last real message, unless it is still an unconfirmed local copy. */
export function confirmedTailMessage(
	meta: MessageListTailMeta,
): MessageListTailMeta["lastRealMessage"] {
	const last = meta.lastRealMessage;
	return last && !String(last.id).startsWith("optimistic-") ? last : null;
}
