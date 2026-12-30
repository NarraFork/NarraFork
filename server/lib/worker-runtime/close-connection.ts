import type { Worker as NodeWorker } from "node:worker_threads";
import { trackDbWriter } from "../../db/write-lock-probe";
import type { WorkerHandle } from "./lifecycle";

/** What a worker posts once its database connections are closed. Exiting by itself says the same. */
export interface ConnectionClosedMessage {
	closed: true;
}

/** How long a retiring worker may take to finish its statement and close its connection. */
const CONNECTION_CLOSE_TIMEOUT_MS = 2_000;

function isClosed(message: unknown): boolean {
	return (message as Partial<ConnectionClosedMessage> | null)?.closed === true;
}

/** Listen on either worker API; returns the undo. */
function onWorkerMessage(
	worker: NodeWorker | globalThis.Worker,
	listener: (message: unknown) => void,
): () => void {
	if ("on" in worker) {
		worker.on("message", listener);
		return () => void worker.off("message", listener);
	}
	const receive = (event: MessageEvent<unknown>) => listener(event.data);
	worker.addEventListener("message", receive);
	return () => worker.removeEventListener("message", receive);
}

/**
 * End a worker that holds a connection to the main database, READ-ONLY ones included: ask it to
 * close the connection, wait for its {@link ConnectionClosedMessage} or its exit, then stop it.
 *
 * Bun ends a thread whose `bun:sqlite` connections are still open by checkpointing every database
 * on them in TRUNCATE mode, attached ones and `query_only` connections included. That takes the
 * database's write lock for the whole copy and its fsync, so the server's own writes fail with
 * "database is locked" while no writer of ours looks busy. A read-only connection takes the lock
 * too, and then cannot write the pages: on Windows SQLite retries the refused write ten times,
 * 1.4 seconds in all, with the lock held. Closing the connection first does not checkpoint while
 * other connections are open. The worker must close it with `close(true)`: after a plain `close()`,
 * one `prepare()` statement nobody finalized keeps the connection open until the thread ends.
 *
 * Bounded: a worker that does not answer is stopped anyway, and named to the write-lock probe
 * as `<name>:exit` until it is gone. Settles like `handle.close()`.
 */
export async function closeConnectionBeforeExit(
	worker: NodeWorker | globalThis.Worker,
	handle: Pick<WorkerHandle<unknown>, "closed" | "exited" | "close">,
	request: unknown,
	name: string,
	timeoutMs: number = CONNECTION_CLOSE_TIMEOUT_MS,
): Promise<void> {
	if (handle.closed || (await connectionClosed(worker, handle, request, timeoutMs)))
		return handle.close();
	const done = trackDbWriter(`${name}:exit`);
	try {
		await handle.close();
	} finally {
		done();
	}
}

/** Whether the worker said its connection is closed, or exited by itself, within the time. */
function connectionClosed(
	worker: NodeWorker | globalThis.Worker,
	handle: Pick<WorkerHandle<unknown>, "exited">,
	request: unknown,
	timeoutMs: number,
): Promise<boolean> {
	return new Promise((resolve) => {
		const finish = (closed: boolean) => {
			clearTimeout(timer);
			removeListener();
			resolve(closed);
		};
		const removeListener = onWorkerMessage(worker, (message) => {
			if (isClosed(message)) finish(true);
		});
		const timer = setTimeout(() => finish(false), timeoutMs);
		handle.exited.then(
			() => finish(true),
			() => finish(false),
		);
		try {
			worker.postMessage(request);
		} catch {
			finish(false);
		}
	});
}
