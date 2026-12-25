import { hotSafe } from "../../hot-safe";

/** Sessions whose values are kept; each is bounded by the script's own store limit. */
const MAX_SESSIONS = 200;

/** What scripts passed to `store()`, per session, until NarraFork restarts. */
const sessions = hotSafe(
	"code-mode-stored-values",
	() => new Map<string, Record<string, unknown>>(),
);

export function storedValues(narratorId: string): Readonly<Record<string, unknown>> {
	return sessions.get(narratorId) ?? {};
}

export function rememberStoredValues(narratorId: string, values: Record<string, unknown>): void {
	if (Object.keys(values).length === 0) return;
	const merged = { ...sessions.get(narratorId), ...values };
	// Re-inserted last, so the session unused for longest is dropped first.
	sessions.delete(narratorId);
	sessions.set(narratorId, merged);
	for (const id of sessions.keys()) {
		if (sessions.size <= MAX_SESSIONS) break;
		sessions.delete(id);
	}
}
