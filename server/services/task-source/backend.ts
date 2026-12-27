/**
 * The task backend read, its cache, and the guard that keeps Dynamic Spec out of outline sessions.
 *
 * A leaf on purpose: `spec-vfs-service` asks it before writing, and the task sources themselves
 * read spec files, so neither may import the other through `task-source/index.ts`.
 *
 * CACHE
 * -----
 * `narrators.task_backend` is written when a session is created and changes only when the import
 * (plan PR 12) moves a session to the outline; a subagent's root never changes. So what a narrator
 * resolves to (its session, the session's column) is kept in memory after the first read and
 * served from there: a turn costs no read for it, a failing database does not flip an outline
 * session to spec for a pass, and the outline source does not read the row a second time. Whatever
 * changes the column calls {@link invalidateTaskBackend}; a deleted narrator is dropped on
 * `narrator:deleted`. The cache holds at most {@link MAX_CACHED} narrators, the least recently
 * used dropped first. `outline.enabled` is applied on every call, never cached.
 */
import { eventBus } from "@server/lib/event-bus";
import { hotOnce, hotSafe } from "@server/lib/hot-safe";
import { catalogError } from "../../lib/errors";
import { isOutlineEnabled, isSpecReplaced } from "../outline/feature";
import type { StoredTaskBackend, TaskBackend } from "./types";

/** The session a narrator's tasks belong to, as cached. */
export interface TaskSession {
	/** The session's `task_backend` column (a subagent's root's), whatever the switch says. */
	backend: StoredTaskBackend;
	subagent: boolean;
	/** The narrator itself, or a subagent's root; null when that root is not known. */
	sessionNarratorId: string | null;
}

const MAX_CACHED = 4096;

const cache = hotSafe("narrafork.taskBackend.sessions", () => new Map<string, TaskSession>());

/**
 * The session of a narrator: from the cache, else one primary-key read (cached when the narrator
 * exists). Null for a narrator that does not exist. A failed read rejects.
 */
export async function readTaskSession(narratorId: string): Promise<TaskSession | null> {
	const cached = cache.get(narratorId);
	if (cached) {
		// Most recently used last.
		cache.delete(narratorId);
		cache.set(narratorId, cached);
		return cached;
	}
	// Loaded on first use: this module is a leaf that `spec-vfs-service` and `narrator-service`
	// import statically, and the outline read pulls in the database module's full surface.
	const { readNarratorTaskBackend } = await import("../outline/access-reads");
	const row = await readNarratorTaskBackend(narratorId);
	if (!row) return null;
	const session: TaskSession = {
		backend: row.backend === "outline" ? "outline" : "spec",
		subagent: row.subagent,
		sessionNarratorId: row.sessionNarratorId,
	};
	cache.set(narratorId, session);
	while (cache.size > MAX_CACHED) {
		const oldest = cache.keys().next().value;
		if (oldest === undefined) break;
		cache.delete(oldest);
	}
	return session;
}

/**
 * Forget what is cached for a narrator and for every narrator whose session it is (its
 * subagents), or for everyone without an argument. The import that moves a session to the outline
 * (plan PR 12) calls it after writing the column.
 */
export function invalidateTaskBackend(narratorId?: string): void {
	if (narratorId === undefined) {
		cache.clear();
		return;
	}
	for (const [id, session] of cache) {
		if (id === narratorId || session.sessionNarratorId === narratorId) cache.delete(id);
	}
}

if (hotOnce("narrafork.taskBackend.listeners")) {
	// A deleted narrator (and, for a deleted session, its subagents' link to it) is forgotten.
	eventBus.on("narrator:deleted", (event) => invalidateTaskBackend(event.narratorId));
}

/**
 * The narrator's task backend: its session's column, `spec` for a narrator that does not exist,
 * and no `outline` while the outline is switched off (see `resolveTaskBackend`). `steps` is never
 * stored: it is what a session that would use Dynamic Spec uses while the file outline replaces it
 * (`isSpecReplaced`).
 */
export async function readTaskBackend(narratorId: string): Promise<TaskBackend> {
	if (isOutlineEnabled() && (await readTaskSession(narratorId))?.backend === "outline")
		return "outline";
	return isSpecReplaced() ? "steps" : "spec";
}

/** Sessions whose Dynamic Spec is being imported into the outline right now, and when it ends. */
const specImports = hotSafe(
	"narrafork.taskBackend.specImports",
	() => new Map<string, Promise<void>>(),
);

/**
 * Mark a session as being imported (outline P2 PR 12b, `outline/spec-import`): until the returned
 * function is called, Dynamic Spec writes to it are refused (`SPEC_IMPORT_IN_PROGRESS`), and a
 * plugin's command waits for the end ({@link waitForSpecImport}). One import per session at a
 * time: the importer does not start a second.
 */
export function beginSpecImport(narratorId: string): () => void {
	let end: () => void = () => {};
	const done = new Promise<void>((resolve) => {
		end = resolve;
	});
	specImports.set(narratorId, done);
	return () => {
		if (specImports.get(narratorId) === done) specImports.delete(narratorId);
		end();
	};
}

export function isSpecImporting(narratorId: string): boolean {
	return specImports.has(narratorId);
}

/**
 * Wait until the session's import ended, at most `maxMs`: a plugin's command then goes where the
 * session's tasks are by then (Dynamic Spec still, or the outline). Returns at once when none runs.
 */
export async function waitForSpecImport(narratorId: string, maxMs = 10_000): Promise<void> {
	const running = specImports.get(narratorId);
	if (!running) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		running,
		new Promise<void>((resolve) => {
			timer = setTimeout(resolve, maxMs);
			timer.unref?.();
		}),
	]);
	if (timer) clearTimeout(timer);
}

/**
 * Refuse a Dynamic Spec write for an outline session: it would land where neither the session
 * nor its continuation look. An outline session's behavior boundary is the behavior page of its
 * session space (outline plan PR 4), so its old `behavior_fence` takes one writer only: the
 * plugin-SOP channel (`pluginSop`: a plugin's SOP command on a subagent's own fence, the import
 * that moved the rest of the fence into the page, and the move of an old SOP to the plugin's block
 * on the page, outline P2 PR 12a). The person (the Spec panel) and the agent are refused like any
 * other spec write. `path` is the normalized spec path (`tasks.json`, `index.md`, …; empty for
 * the whole namespace).
 */
export async function assertSpecWritable(
	narratorId: string,
	path: string,
	options: { pluginSop?: boolean; person?: boolean } = {},
): Promise<void> {
	if (path === "behavior_fence" && options.pluginSop === true) return;
	// While the file outline replaces Dynamic Spec the fence stays where it is, for people only.
	if (
		path === "behavior_fence" &&
		options.person === true &&
		(await readTaskBackend(narratorId)) === "steps"
	)
		return;
	// The import reads the session's Dynamic Spec and moves the session only when what it read is
	// still what is there: a write in between would be left behind (outline P2 PR 12b).
	if (specImports.has(narratorId)) throw catalogError("SPEC_IMPORT_IN_PROGRESS");
	await assertSpecTasksUsed(narratorId);
}

/**
 * Refuse a Dynamic Spec task read or write for an outline session (a plugin's task commands):
 * its tasks are not there, and an empty answer would read as an idle session.
 */
export async function assertSpecTasksUsed(narratorId: string): Promise<void> {
	const backend = await readTaskBackend(narratorId);
	if (backend === "steps") throw catalogError("SPEC_IN_OUTLINE_SESSION");
	if (backend === "outline") {
		// A session the import moved: the refusal says its old files are read-only and where
		// their content is now (outline P2 PR 12b2); same code, so callers behave the same.
		const session = await readTaskSession(narratorId).catch(() => null);
		const root = session?.subagent ? null : (session?.sessionNarratorId ?? narratorId);
		if (root) {
			const { isSpecImportedSession } = await import("../outline/spec-import/state");
			if (await isSpecImportedSession(root)) throw catalogError("SPEC_MOVED_TO_OUTLINE");
		}
		throw catalogError("SPEC_IN_OUTLINE_SESSION");
	}
}
