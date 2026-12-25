import type { Worker } from "node:worker_threads";
import type { WorkerHandle } from "./lifecycle";

/** What a worker posts once its database connection is closed. */
export interface ConnectionClosedMessage {
	closed: true;
}

/** How long a retiring worker may take to finish its statement and close its connection. */
const CONNECTION_CLOSE_TIMEOUT_MS = 2_000;

/**
 * Ask a worker that holds a WRITABLE database connection to close it, and wait for its
 * {@link ConnectionClosedMessage}. Call this before terminating such a worker.
 *
 * Bun ends a thread that still has a writable `bun:sqlite` connection open by checkpointing every
 * database on it in TRUNCATE mode, attached ones and `query_only` connections included. That takes
 * the database's write lock for the whole copy and its fsync, so the server's own writes fail with
 * "database is locked" while no writer of ours looks busy. Closing the connection first does not
 * checkpoint while other connections are open.
 *
 * Bounded, and never rejects: the caller terminates the thread either way.
 */
export function closeConnectionBeforeExit(
	worker: Worker,
	handle: Pick<WorkerHandle<unknown>, "closed">,
	request: unknown,
	timeoutMs: number = CONNECTION_CLOSE_TIMEOUT_MS,
): Promise<void> {
	if (handle.closed) return Promise.resolve();
	return new Promise((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			worker.off("message", onMessage);
			worker.off("exit", finish);
			resolve();
		};
		const onMessage = (message: unknown) => {
			if ((message as Partial<ConnectionClosedMessage> | null)?.closed === true) finish();
		};
		const timer = setTimeout(finish, timeoutMs);
		worker.on("message", onMessage);
		worker.once("exit", finish);
		try {
			worker.postMessage(request);
		} catch {
			finish();
		}
	});
}
