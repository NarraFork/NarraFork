import { AsyncLocalStorage } from "node:async_hooks";
import { subscribe } from "node:diagnostics_channel";
import { stallTimeBetween } from "../event-loop-monitor";
import { hotSafe } from "../hot-safe";

const MAX_MS = 2_147_483_647; // PostgreSQL integer, including totals across resends.

/** Sum observations per TTFT window. Local writes and gateway reads can overlap. */
export class RequestUploadTiming {
	private localElapsed?: number;
	private localStalled = false;
	private gatewayElapsed?: number;
	private frozen = false;

	recordSend(start: number, end: number): void {
		if (this.frozen || this.localStalled) return;
		// The transport may have continued during a JS stall. Neither subtracting the
		// stall nor keeping just the other sends gives a reliable total for this request.
		if (stallTimeBetween(start, end).stalledMs > 0) {
			this.localStalled = true;
			return;
		}
		this.localElapsed = (this.localElapsed ?? 0) + (end - start);
	}

	recordGatewayReceive(headers: Headers, callMs: number): void {
		if (this.frozen) return;
		const raw = headers.get("X-NarraFork-Request-Receive-Ms");
		// Headers.get joins duplicate values with a comma; accept only decimal digits.
		if (raw === null || !/^\d+$/.test(raw)) return;
		const ms = Number(raw);
		if (ms > callMs || ms > MAX_MS) return;
		this.gatewayElapsed = (this.gatewayElapsed ?? 0) + ms;
	}

	/** A later reconnect must not contribute time outside this record's TTFT. */
	freeze(): void {
		this.frozen = true;
	}

	get ms(): number | undefined {
		if (this.localStalled || this.localElapsed === undefined) return undefined;
		const ms = Math.round(this.localElapsed);
		return ms <= MAX_MS ? ms : undefined;
	}

	get gatewayReceiveMs(): number | undefined {
		const ms = this.gatewayElapsed;
		return ms !== undefined && ms <= MAX_MS ? ms : undefined;
	}
}

// Bun fetch publishes these events before writing and once the local transport has
// accepted the body. Neither implies remote receipt. The wait for response headers
// includes queueing and prefill, so it only bounds the explicit gateway measurement.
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
		start.timing.recordSend(start.at, performance.now());
	});
	return scope;
}

/** Scope only the actual model POST, never auxiliary fetches or request preparation. */
export function withHttpUploadTiming(
	timing: RequestUploadTiming | undefined,
	send: () => Promise<Response>,
): Promise<Response> {
	if (!timing) return send();
	// A pre-reload subscription still calls the old, duration-only recorder.
	const scope = hotSafe("narrafork.requestUploadScope.v2", createUploadScope);
	const startedAt = performance.now();
	return scope.run(timing, send).then((response) => {
		timing.recordGatewayReceive(response.headers, performance.now() - startedAt);
		return response;
	});
}
