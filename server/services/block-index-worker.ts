/**
 * block-index-worker.ts — the one thread that writes the search index file
 * (`db/search-index-store.ts`). It runs the steps of `block-index-core.ts` on its own connections
 * to that file and to the main database, one at a time, as `narrator-block-index.ts` asks. `stop`
 * cuts a step's pauses short, then closes both connections.
 */

import type { Database } from "bun:sqlite";
import { parentPort } from "node:worker_threads";
import { openDatabase } from "../db/connection";
import type { ConnectionClosedMessage } from "../lib/worker-runtime/close-connection";
import {
	applyBlockIndexChanges,
	type ChangesResult,
	clearRetiredBlockIndex,
	type FillResult,
	fillSearchIndex,
	isSearchIndexFilled,
	newBlockIndexPacing,
	openSearchIndex,
	type StepOptions,
} from "./block-index-core";

export interface OpenResult {
	filled: boolean;
	/** Why the file was started over, or null. */
	rebuilt: string | null;
}

/** Each step's request (without its id) and answer. */
export interface BlockIndexSteps {
	open: { request: { dbPath: string; filePath: string }; result: OpenResult };
	changes: { request: { afterSeq: number; main: boolean }; result: ChangesResult };
	fill: { request: Record<never, never>; result: FillResult };
	clear: { request: Record<never, never>; result: boolean };
}

type StepRequest = {
	[Action in keyof BlockIndexSteps]: {
		action: Action;
		id: number;
	} & BlockIndexSteps[Action]["request"];
}[keyof BlockIndexSteps];

export type BlockIndexWorkerRequest = { action: "ping" } | { action: "stop" } | StepRequest;
export type BlockIndexWorkerResponse =
	{ id: number; result: unknown } | { id: number; error: string };

let app: Database | undefined;
let file: Database | undefined;
let stepping = false;
const pacing = newBlockIndexPacing();
const stopping = new AbortController();

/** See lib/worker-runtime/close-connection.ts: ending with one open would lock its database. */
function closeConnections(): void {
	for (const connection of [app, file])
		try {
			connection?.close(true);
		} catch {
			// The thread ends next; nothing else can be done with it here.
		}
	app = undefined;
	file = undefined;
	parentPort?.postMessage({ closed: true } satisfies ConnectionClosedMessage);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		if (stopping.signal.aborted) return resolve();
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			stopping.signal.removeEventListener("abort", done);
			resolve();
		}
		stopping.signal.addEventListener("abort", done, { once: true });
	});
}

const options: StepOptions = { sleep, signal: stopping.signal };

function open(dbPath: string, filePath: string): OpenResult {
	if (app) throw new Error("Search index worker already opened its files");
	const main = openDatabase(dbPath);
	// The server's own writes come first: this connection waits briefly and backs off.
	main.run("PRAGMA busy_timeout = 50");
	try {
		const opened = openSearchIndex(main, filePath);
		app = main;
		file = opened.file;
		return { filled: isSearchIndexFilled(file), rebuilt: opened.rebuilt };
	} catch (error) {
		main.close();
		throw error;
	}
}

async function run(request: StepRequest): Promise<unknown> {
	if (request.action === "open") return open(request.dbPath, request.filePath);
	if (!app || !file) throw new Error("Search index worker has not opened its files");
	switch (request.action) {
		case "changes":
			return await applyBlockIndexChanges({ app, file }, request, pacing, options);
		case "fill":
			return await fillSearchIndex(app, file, options);
		case "clear":
			return await clearRetiredBlockIndex(app, pacing, options);
	}
}

parentPort?.on("message", async (message: BlockIndexWorkerRequest) => {
	if (message.action === "ping") {
		parentPort?.postMessage({ ready: true });
		return;
	}
	if (message.action === "stop") {
		stopping.abort();
		if (!stepping) closeConnections();
		return;
	}
	stepping = true;
	try {
		const result = await run(message);
		parentPort?.postMessage({ id: message.id, result } satisfies BlockIndexWorkerResponse);
	} catch (error) {
		parentPort?.postMessage({
			id: message.id,
			error: error instanceof Error ? error.message : String(error),
		} satisfies BlockIndexWorkerResponse);
	} finally {
		stepping = false;
		if (stopping.signal.aborted) closeConnections();
	}
});
