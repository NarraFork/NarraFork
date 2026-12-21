import { parentPort } from "node:worker_threads";
import { computeDiff, DiffLimitError } from "./compute";
import { type DiffJob, type DiffReply, MAX_REPLY_BYTES } from "./protocol";

const port = parentPort;
if (!port) throw new Error("A diff worker requires a parent thread");
port.on("message", (job: DiffJob | { action: "ping" }) => {
	if ("action" in job) {
		port.postMessage({ ready: true });
		return;
	}
	const { requestId, request } = job;
	const kind = request.kind;
	let reply: DiffReply;
	try {
		const value = computeDiff(request);
		// The input/edit ceilings already bound native allocations. Bound the resulting
		// wire payload as well, including escape expansion, before cloning it to the server.
		if (Buffer.byteLength(JSON.stringify(value)) > MAX_REPLY_BYTES) {
			throw new DiffLimitError("Diff response exceeds 16 MiB. Split the change and retry.");
		}
		reply = { requestId, kind, ok: true, value };
	} catch (error) {
		reply = {
			requestId,
			kind,
			ok: false,
			limit: error instanceof DiffLimitError,
			message: error instanceof Error ? error.message.slice(0, 1024) : "Diff computation failed",
		};
	}
	port.postMessage(reply);
});
