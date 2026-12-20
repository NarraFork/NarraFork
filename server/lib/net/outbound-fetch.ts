import type { Dispatcher } from "undici";
import { ProxyAgent } from "undici/index.js";
import {
	redactDiagnosticHeaders,
	redactDiagnosticText,
	redactDiagnosticUrl,
} from "./diagnostic-redaction";
import { isTransientTlsHandshakeError } from "./tls-transport-error";

const MAX_VERBOSE_OUTPUT_CHARS = 64 * 1024;
type OutboundFetchOverride = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

let outboundFetchOverride: OutboundFetchOverride | null = null;

export type OutboundFetchRetryPolicy = "never" | "idempotent-only" | "always";

export interface OutboundFetchOptions {
	proxyUrl?: string;
	tlsRejectUnauthorized?: boolean;
	/**
	 * Permit one pre-response transport retry. Without native ALPN negotiation,
	 * auto-following reads need this permission to probe H2. Explicit "never"
	 * requests a single attempt without H2 probing.
	 */
	retryPolicy?: OutboundFetchRetryPolicy;
	/** Admin model-test trace. Values are restricted to a diagnostic-safe allowlist. */
	verbose?: boolean;
}

export class OutboundProxyConfigurationError extends Error {
	readonly code: "INVALID_OUTBOUND_PROXY_URL" | "UNSUPPORTED_OUTBOUND_PROXY_PROTOCOL";
	readonly protocol?: string;

	constructor(options: {
		code: "INVALID_OUTBOUND_PROXY_URL" | "UNSUPPORTED_OUTBOUND_PROXY_PROTOCOL";
		protocol?: string;
		supportedProtocols?: string[];
	}) {
		const supported = options.supportedProtocols ?? ["http", "https"];
		const message =
			options.code === "INVALID_OUTBOUND_PROXY_URL"
				? "The configured outbound proxy URL is invalid."
				: `Unsupported outbound proxy protocol "${options.protocol ?? "unknown"}". ` +
					`Supported protocols are ${supported.join(", ")}.`;
		super(message);
		this.name = "OutboundProxyConfigurationError";
		this.code = options.code;
		this.protocol = options.protocol;
	}
}

const SUPPORTED_PROXY_PROTOCOLS = new Set(["http:", "https:"]);

function normalizeProxyUrl(proxyUrl: string, supportedProtocols: Set<string>): URL {
	const trimmed = proxyUrl.trim();
	const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
	let parsed: URL;
	try {
		parsed = new URL(normalized);
	} catch {
		throw new OutboundProxyConfigurationError({ code: "INVALID_OUTBOUND_PROXY_URL" });
	}
	if (!supportedProtocols.has(parsed.protocol.toLowerCase())) {
		throw new OutboundProxyConfigurationError({
			code: "UNSUPPORTED_OUTBOUND_PROXY_PROTOCOL",
			protocol: parsed.protocol.replace(/:$/, "").toLowerCase(),
			supportedProtocols: [...supportedProtocols].map((protocol) => protocol.replace(/:$/, "")),
		});
	}
	return parsed;
}

function createProxyDispatcher(proxyUrl: string, tlsRejectUnauthorized: boolean): Dispatcher {
	const parsed = normalizeProxyUrl(proxyUrl, SUPPORTED_PROXY_PROTOCOLS);
	return new ProxyAgent({
		uri: parsed.toString(),
		requestTls: { rejectUnauthorized: tlsRejectUnauthorized },
	});
}

function writeVerboseBlock(lines: string[]): void {
	const output = lines.join("\n");
	console.error(
		output.length <= MAX_VERBOSE_OUTPUT_CHARS
			? output
			: `${output.slice(0, MAX_VERBOSE_OUTPUT_CHARS)}\n... [verbose output truncated]`,
	);
}

// Bun 1.5 only offers both protocols in one ClientHello with its process-wide
// experiment. Respect an existing opt-in; never enable it for unrelated fetches.
const nativeHttp2Negotiation =
	process.execArgv.includes("--experimental-http2-fetch") ||
	process.env.BUN_FEATURE_FLAG_EXPERIMENTAL_HTTP2_CLIENT === "1";

const HTTP1_HEADERS = [
	"connection",
	"host",
	"keep-alive",
	"proxy-connection",
	"te",
	"transfer-encoding",
	"upgrade",
];

function canFallBackToHttp1(error: unknown, methodReplayAllowed: boolean): boolean {
	if (!(error instanceof TypeError) || !("code" in error)) return false;
	// With pinned H2 Bun 1.5 maps HTTP_1_1_REQUIRED and ordinary resets to
	// the same error. Only replay an ambiguous reset under an explicit contract.
	if (error.code === "HTTP2StreamReset") return methodReplayAllowed;
	// No ALPN selection vs. a TLS alert for no_application_protocol. Bun reports
	// the latter as a handshake failure, not a dedicated ALPN code. A bare EPROTO
	// or certificate rejection is not evidence of this failure. Never relax TLS.
	return (
		error.code === "HTTP2Unsupported" ||
		(error.code === "EPROTO" && error.message.startsWith("EPROTO: The TLS handshake failed."))
	);
}

const RETRYABLE_TRANSPORT_CODES = new Set([
	"ECONNRESET",
	"EPIPE",
	"ETIMEDOUT",
	"EAI_AGAIN",
	"ENETDOWN",
	"ENETUNREACH",
	"ECONNREFUSED",
	"UND_ERR_SOCKET",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"CONNECTIONREFUSED",
	"CONNECTIONRESET",
	"CONNECTIONABORTED",
]);

const RETRYABLE_TRANSPORT_PATTERNS = [
	"socket connection was closed unexpectedly",
	"connection was closed unexpectedly",
	"socket hang up",
	"connection reset",
	"econnreset",
	"etimedout",
	"eai_again",
	"fetch failed",
	"failed to fetch",
	"network error",
	"unable to connect",
	"the operation timed out",
];

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted) return true;
	return error instanceof Error && error.name === "AbortError";
}

function isRetryableTransportError(error: unknown): boolean {
	let current = error;
	let depth = 0;
	const messages: string[] = [];
	while (current && typeof current === "object" && depth < 5) {
		const value = current as { code?: unknown; message?: unknown; cause?: unknown };
		if (typeof value.code === "string" && RETRYABLE_TRANSPORT_CODES.has(value.code.toUpperCase())) {
			return true;
		}
		if (typeof value.message === "string") messages.push(value.message.toLowerCase());
		if (!value.cause || value.cause === current) break;
		current = value.cause;
		depth++;
	}
	return messages.some((message) =>
		RETRYABLE_TRANSPORT_PATTERNS.some((pattern) => message.includes(pattern)),
	);
}

const IDEMPOTENT_HTTP_METHODS = new Set(["GET", "HEAD", "PUT", "DELETE", "OPTIONS", "TRACE"]);

function retryPolicyAllowsMethod(policy: OutboundFetchRetryPolicy, method: string): boolean {
	if (policy === "never") return false;
	return policy === "always" || IDEMPOTENT_HTTP_METHODS.has(method);
}

function prepareRetryInput(
	input: string | URL | Request,
	body: BodyInit | null | undefined,
	allowRequestBodyClone: boolean,
): string | URL | Request | undefined {
	// A caller-provided stream may already be consumed when the first fetch fails.
	if (body instanceof ReadableStream) return undefined;
	// Never re-read a mutable URL after its proxy/target was already checked.
	if (!(input instanceof Request)) return input instanceof URL ? input.href : input;
	// A Request body is a stream, so cloning tees it and the unread branch buffers
	// the whole body until it is dropped. Only pay that when the method itself is
	// replayable; a bodyless Request has nothing to tee.
	if (!allowRequestBodyClone && input.body !== null) return undefined;
	try {
		// Clone before the first attempt so a cloneable Request body has an independent replay branch.
		return input.clone();
	} catch {
		return undefined;
	}
}

/**
 * Whether a failed attempt may be replayed on a fresh connection.
 *
 * Two independent grounds, because "is a replay safe?" and "is this failure
 * transient?" are different questions:
 * - A TLS handshake that failed for an unattributable reason never handed a
 *   single request byte to the peer, so replaying it cannot duplicate a side
 *   effect. Method and idempotency are irrelevant; only an explicit
 *   `retryPolicy: "never"` opts out.
 * - Any other transient transport failure may have already delivered the
 *   request, so it stays gated on the method being replayable under the policy.
 */
function shouldReplayTransportFailure(
	error: unknown,
	retryPolicy: OutboundFetchRetryPolicy,
	methodReplayAllowed: boolean,
): boolean {
	if (retryPolicy === "never") return false;
	if (isTransientTlsHandshakeError(error)) return true;
	return methodReplayAllowed && isRetryableTransportError(error);
}

/**
 * Fetch through Bun's native transport so streaming Response bodies and
 * AbortSignal use Bun's supported implementation. Direct requests pass
 * `proxy: false` (Bun 1.4.3+) to bypass ambient HTTP(S)_PROXY. Startup also
 * blanks proxy variables via `net/proxy-env.ts` as defence in depth; an empty
 * string is not a per-request opt-out. Configured proxies are limited to the
 * HTTP(S) protocols supported by Bun fetch.
 */
export async function outboundFetch(
	input: string | URL | Request,
	init?: RequestInit & Pick<BunFetchRequestInit, "protocol">,
	options: OutboundFetchOptions = {},
): Promise<Response> {
	if (outboundFetchOverride) return outboundFetchOverride(input as RequestInfo | URL, init);
	const rawUrl = input instanceof Request ? input.url : String(input);
	const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
	const requestHeaders = new Headers(
		init?.headers ?? (input instanceof Request ? input.headers : undefined),
	);
	// Connection reuse is deliberately left to Bun's pool: no `Connection: close` here.
	//
	// Forcing it (as this function used to) made every outbound request perform a fresh
	// TCP+TLS handshake, and a tool-heavy narrator turn issues one request per tool
	// round-trip — so a single turn took that gamble several times over. On multi-hop
	// gateway paths a fresh connection is materially more likely to land on a hop that
	// accepts the connection but never delivers the request: the stream then goes silent
	// with no data, no FIN and no RST until that hop's own idle reaper fires, which is
	// why the observed death window floated (249-736s) instead of matching any timeout
	// of ours. Controlling for provider (nug2 only, counting every silent-failure shape)
	// the weekly rate went 0.43% / 0.00% in the two weeks before this header landed to
	// 2.00% in the week it landed and 1.7-3.0% after — 0.667% -> 2.584% across the
	// boundary. The one direct-API provider stayed at 0.018% throughout.
	//
	// The risk the header targeted — inheriting a pooled connection that accepts a
	// request but never answers — is already covered, in two layers depending on how the
	// bad connection reveals itself:
	//   - Reset/refused right away: shouldReplayTransportFailure() below replays onto a
	//     fresh connection. Note this layer only helps a streaming AI call for TLS
	//     handshake failures, since those POSTs are not in IDEMPOTENT_HTTP_METHODS and a
	//     non-idempotent request must not be silently replayed once it may have landed.
	//   - Accepted then silent: the stale-read guard in shared/stream-timeout.ts raises
	//     StreamStaleError, which error-handling.ts classifies as retryable so the agent
	//     loop reissues the turn.
	// Re-adding the header would reintroduce the per-request gamble to guard against
	// something both layers already handle.
	const proxy = options.proxyUrl
		? normalizeProxyUrl(options.proxyUrl, SUPPORTED_PROXY_PROTOCOLS).toString()
		: false;
	const fetchInit: BunFetchRequestInit = {
		...init,
		headers: requestHeaders,
		proxy,
		...(options.tlsRejectUnauthorized === false ? { tls: { rejectUnauthorized: false } } : {}),
	};
	const retryPolicy = options.retryPolicy ?? "never";
	const methodReplayAllowed = retryPolicyAllowsMethod(retryPolicy, method);
	const redirect = fetchInit.redirect ?? (input instanceof Request ? input.redirect : "follow");
	// With automatic redirects a handshake failure could be on a later hop.
	// Retrying the initial URL then requires permission to replay the request.
	const singleHop = redirect === "manual" || redirect === "error";
	// Even with an ambient Bun flag, uploads, POSTs and explicit single-attempt
	// requests must not acquire Bun's implicit H2 replay (including REFUSED_STREAM).
	const preferHttp2 =
		fetchInit.protocol === undefined &&
		proxy === false &&
		(method === "GET" || method === "HEAD") &&
		options.retryPolicy !== "never" &&
		(nativeHttp2Negotiation || singleHop || methodReplayAllowed) &&
		fetchInit.body == null &&
		!(input instanceof Request && input.body !== null) &&
		!fetchInit.unix &&
		!fetchInit.session &&
		/^https:\/\//i.test(rawUrl) &&
		!HTTP1_HEADERS.some((name) => requestHeaders.has(name)) &&
		process.env.NARRAFORK_OUTBOUND_HTTP2 !== "0";
	const tryHttp2 = preferHttp2 && !nativeHttp2Negotiation;
	if (!preferHttp2) fetchInit.protocol ??= "http1.1";

	// Protocol fallback and any authorised transport replay share one retry slot.
	// By default a single-hop read can retry a failed negotiation, not a reset.
	const retryInput =
		retryPolicy === "never" && !tryHttp2
			? undefined
			: prepareRetryInput(input, init?.body, methodReplayAllowed);
	const attempts = retryInput === undefined ? [input] : [input, retryInput];
	const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);

	for (const [attempt, attemptInput] of attempts.entries()) {
		if (options.verbose) {
			writeVerboseBlock([
				`> ${method} ${redactDiagnosticUrl(rawUrl)}${attempt > 0 ? " [retry]" : ""}`,
				...redactDiagnosticHeaders(requestHeaders).map((header) => `> ${header}`),
			]);
		}
		try {
			const response = await fetch(
				attemptInput,
				tryHttp2 ? { ...fetchInit, protocol: attempt === 0 ? "http2" : "http1.1" } : fetchInit,
			);
			if (options.verbose) {
				writeVerboseBlock([
					`< HTTP ${response.status} ${redactDiagnosticText(response.statusText)}`,
					...redactDiagnosticHeaders(response.headers).map((header) => `< ${header}`),
				]);
			}
			return response;
		} catch (error) {
			const shouldRetry =
				attempt + 1 < attempts.length &&
				!isAbortError(error, signal) &&
				((tryHttp2 && canFallBackToHttp1(error, methodReplayAllowed)) ||
					shouldReplayTransportFailure(error, retryPolicy, methodReplayAllowed));
			if (options.verbose) {
				const message = redactDiagnosticText(
					error instanceof Error ? error.message : String(error),
				);
				const code =
					error && typeof error === "object" && "code" in error
						? String((error as { code?: unknown }).code ?? "")
						: "";
				writeVerboseBlock([
					`< NETWORK ERROR${code ? ` ${code}` : ""}: ${message}${shouldRetry ? " [retrying]" : ""}`,
				]);
			}
			if (!shouldRetry) throw error;
		}
	}
	throw new Error("Outbound fetch exhausted without returning a response");
}

/** Explicit test-only injection; production callers must never set this. */
export function setOutboundFetchOverrideForTest(override: OutboundFetchOverride | null): void {
	outboundFetchOverride = override;
}

/** Create a caller-owned proxy dispatcher for non-fetch clients. */
export function createOutboundProxyDispatcher(
	proxyUrl: string,
	tlsRejectUnauthorized = true,
): Dispatcher {
	return createProxyDispatcher(proxyUrl, tlsRejectUnauthorized);
}

/** Backward-compatible dispatcher factory for non-fetch clients. */
export function createHttpProxyDispatcher(proxyUrl: string): Dispatcher {
	return createOutboundProxyDispatcher(proxyUrl);
}

/** No shared dispatchers remain; retained as a compatibility/test teardown hook. */
export function closeOutboundFetchDispatchers(): Promise<void> {
	return Promise.resolve();
}
