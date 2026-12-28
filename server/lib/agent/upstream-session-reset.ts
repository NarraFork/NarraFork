/**
 * Tells providers that keep their own state per conversation (a local process, not only a
 * server-side id) that a narrator's history was compacted, cleared or rewound.
 *
 * A leaf module on purpose: providers must not import the narrator session runtime.
 */

const listeners = new Set<(narratorId: string) => void>();

export function onUpstreamSessionReset(listener: (narratorId: string) => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function notifyUpstreamSessionReset(narratorId: string): void {
	for (const listener of listeners) {
		try {
			listener(narratorId);
		} catch {
			// Provider cleanup must never block a history change.
		}
	}
}
