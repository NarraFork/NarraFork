import { AsyncLocalStorage } from "node:async_hooks";
import { subscribe } from "node:diagnostics_channel";
import { hotSafe } from "../hot-safe";

/** One API record. Sum completed sends on internal resends, not the wait between them. */
export class RequestUploadTiming {
	private elapsed?: number;
	private frozen = false;

	record(ms: number): void {
		if (!this.frozen) this.elapsed = (this.elapsed ?? 0) + ms;
	}

	/** A later reconnect must not contribute time outside this record's TTFT. */
	freeze(): void {
		this.frozen = true;
	}

	get ms(): number | undefined {
		return this.elapsed === undefined ? undefined : Math.round(this.elapsed);
	}
}

// Bun fetch publishes these events before writing and once the local transport has
// accepted the body. Neither implies remote receipt. Never substitute response headers:
// that would include upstream queueing and prefill. No request headers/body are retained.
function createUploadScope() {
	const scope = new AsyncLocalStorage<RequestUploadTiming>();
	const starts = new WeakMap<object, { timing: RequestUploadTiming; at: number }>();
	subscribe("undici:client:sendHeaders", (message) => {
		const timing = scope.getStore();
		if (!timing) return;
		const request = (message as { request?: object } | null)?.request;
		if (request && typeof request === "object") {
			starts.set(request, { timing, at: performance.now() });
		}
	});
	subscribe("undici:request:bodySent", (message) => {
		const request = (message as { request?: object } | null)?.request;
		if (!request) return;
		const start = starts.get(request);
		if (!start) return;
		starts.delete(request);
		start.timing.record(performance.now() - start.at);
	});
	return scope;
}

/** Scope only the actual model POST, never auxiliary fetches or request preparation. */
export function withHttpUploadTiming(
	timing: RequestUploadTiming | undefined,
	send: () => Promise<Response>,
): Promise<Response> {
	if (!timing) return send();
	return hotSafe("narrafork.requestUploadScope", createUploadScope).run(timing, send);
}
