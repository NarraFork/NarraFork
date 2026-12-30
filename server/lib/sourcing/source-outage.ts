/**
 * Sources that cannot be reached right now, in memory only.
 *
 * The agent loop reports how each request ended. A source that keeps failing to connect is set
 * aside for a while, which `auto:` routing reads as "cannot serve" (`auto-route-signals.ts`), so
 * the next retry goes to another source of the same model. `<prefix>:<model>` selections never
 * look here: naming a service means staying on it.
 *
 * Ordinary errors do not count: an answer from the source, whatever it says, proves it is there.
 */
import { diagnosticsFromError } from "@shared/agent-protocol/error-diagnostics";
import {
	classifyNetworkError,
	NetworkRequestError,
	serializeDiagnosticError,
} from "../agent/diagnostic-fetch";
import { logger } from "../logger";

/** Failures in a row before a source is set aside. With the loop's backoff, about 15 seconds. */
export const OUTAGE_FAILURES = 3;
/** Many sessions can fail in the same instant; a blip that short is not an outage. */
export const OUTAGE_MIN_SPAN_MS = 5_000;
/** How long a source is skipped after its last failure, before it may be tried again. */
export const OUTAGE_SKIP_MS = 10 * 60_000;

/** No HTTP response at all (`NetworkRequestError.category`). A local abort is not one of them. */
const UNREACHABLE_CATEGORIES = new Set([
	"dns",
	"connection_refused",
	"connection_reset",
	"timeout",
	"tls",
	"proxy",
]);
/** A gateway saying that it could not reach the server behind it; 52x and 530 are Cloudflare's. */
const UNREACHABLE_STATUSES = new Set([502, 504, 521, 522, 523, 530]);

interface Failures {
	count: number;
	since: number;
	last: number;
	/** The address does not exist, so retrying it is pointless. */
	definite: boolean;
}
/** By prefix when the host is unreachable, by full binding when only its gateway answered. */
const failures = new Map<string, Failures>();

export function isUnreachableStatus(status: number): boolean {
	return UNREACHABLE_STATUSES.has(status);
}

/** No HTTP response came back, whether or not the error went through the diagnostic layer. */
export function isUnreachableError(err: unknown): boolean {
	return UNREACHABLE_CATEGORIES.has(
		err instanceof NetworkRequestError
			? err.category
			: classifyNetworkError(serializeDiagnosticError(err)),
	);
}

/** What the failure says is out of reach: the host, one model behind it, or nothing. */
export function unreachableScope(err: unknown): "source" | "model" | null {
	let current = err;
	for (let depth = 0; current && typeof current === "object" && depth < 4; depth++) {
		const { name, category, cause } = current as Record<string, unknown>;
		if (name === "NetworkRequestError")
			return UNREACHABLE_CATEGORIES.has(String(category)) ? "source" : null;
		current = cause;
	}
	const obj = (err && typeof err === "object" ? err : {}) as Record<string, unknown>;
	// `httpStatus` is what the upstream really answered; a page that is not JSON reports 502 itself.
	const status = obj.httpStatus ?? obj.status ?? diagnosticsFromError(err)?.statusCode;
	return isUnreachableStatus(Number(status)) ? "model" : null;
}

function isHostUnknown(err: unknown): boolean {
	return !!err && typeof err === "object" && (err as { code?: unknown }).code === "ENOTFOUND";
}

function isOut(entry: Failures | undefined, now: number): boolean {
	return (
		!!entry &&
		now - entry.last < OUTAGE_SKIP_MS &&
		(entry.definite ||
			(entry.count >= OUTAGE_FAILURES && entry.last - entry.since >= OUTAGE_MIN_SPAN_MS))
	);
}

/** `binding` is the full `<prefix>:<model>` the failed request went to. */
export function noteSourceFailure(
	prefix: string,
	binding: string,
	err: unknown,
	now = Date.now(),
): void {
	const scope = unreachableScope(err);
	// Any other HTTP answer came from the source itself.
	if (!scope) {
		if (typeof (err as { status?: unknown } | null)?.status === "number")
			noteSourceReached(prefix, binding);
		return;
	}
	const key = scope === "source" ? prefix : binding;
	const known = failures.get(key);
	const streak = known && now - known.last < OUTAGE_SKIP_MS * 2 ? known : undefined;
	const entry: Failures = {
		count: (streak?.count ?? 0) + 1,
		since: streak?.since ?? now,
		last: now,
		definite: isHostUnknown(err),
	};
	failures.set(key, entry);
	if (isOut(entry, now) && !isOut(known, now))
		logger.warn("Model source cannot be reached; auto routing skips it for now", {
			source: key,
			failures: entry.count,
		});
}

/** The source answered, so whatever was wrong is over. */
export function noteSourceReached(prefix: string, binding: string): void {
	failures.delete(prefix);
	failures.delete(binding);
}

export function isSourceOut(prefix: string, binding?: string, now = Date.now()): boolean {
	return (
		isOut(failures.get(prefix), now) || (binding !== undefined && isOut(failures.get(binding), now))
	);
}

export function __resetSourceOutagesForTests(): void {
	failures.clear();
}
