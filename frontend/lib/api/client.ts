import { apiUrl } from "@frontend/lib/base-path";
import { businessTransport } from "@frontend/lib/business-transport";
import { clearCurrentUserCache } from "@frontend/lib/current-user-cache";
import { isSessionInvalidResponse } from "@shared/session-auth";

/**
 * The API root, resolved against the app's mount prefix.
 *
 * A FUNCTION, not the former `export const BASE = "/api"`. The prefix is derived from
 * the document (see `lib/base-path.ts`), and a module-level constant is evaluated at
 * import time with no way to correct it afterwards — under a mount prefix every call
 * site that captured it would keep addressing the origin root, which is the proxy,
 * not us.
 *
 * Never ends in a slash, because every call site spells it `` `${apiBase()}/x` ``.
 */
export function apiBase(): string {
	return apiUrl();
}
const TOKEN_KEY = "narrafork_token";
const DECISION_LOGIN_KEY = "narrafork_decision_login";
const MAX_RESPONSE_TEXT_PREVIEW_CHARS = 120_000;

export class ApiError extends Error {
	status: number;
	data?: Record<string, unknown>;
	constructor(message: string, status: number, data?: Record<string, unknown>) {
		super(message);
		this.status = status;
		this.data = data;
	}
}

/**
 * Observers of session-token changes.
 *
 * Exists for the editor-host bridge (`lib/host-bridge.ts`), which mirrors the token into
 * VS Code's SecretStorage. A one-shot injection at panel load is not enough: a re-login
 * or sign-out in the panel replaces the token, so a host copy taken at load time goes
 * stale on its own. The staleness surfaces later and somewhere else — the NEXT panel
 * injects a dead token and the user is bounced to the login screen with nothing
 * explaining why — which is why the notification lives at the storage boundary rather
 * than at the call sites that happen to log in.
 */
type TokenChangeListener = (token: string | null) => void;
const tokenChangeListeners = new Set<TokenChangeListener>();

export interface AuthSnapshot {
	readonly generation: number;
	readonly hasToken: boolean;
	readonly userId: string | null;
}

const authListeners = new Set<() => void>();
let authSnapshot: AuthSnapshot = Object.freeze({ generation: 0, hasToken: false, userId: null });
let observedToken: string | null | undefined;
let notifiedGeneration = 0;
let storageWindow: Window | undefined;

// A page-local generation restarts on reload. Use a separate non-secret label
// for persisted decision drafts, never a credential or a substring of one.
let decisionLogin = "";
function loginId(renew: boolean) {
	const fresh =
		typeof globalThis.crypto?.getRandomValues === "function"
			? Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-")
			: `${Date.now()}-${Math.random()}`;
	try {
		const stored = !renew && localStorage.getItem(DECISION_LOGIN_KEY);
		if (stored && /^[0-9.-]{10,64}$/.test(stored)) return stored;
		localStorage.setItem(DECISION_LOGIN_KEY, fresh);
	} catch {
		// Storage may be unavailable; a fresh in-memory scope is still isolated.
	}
	return fresh;
}

export function decisionLoginScope(auth: AuthSnapshot): string {
	return auth === authSnapshot && decisionLogin ? decisionLogin : `volatile:${auth.generation}`;
}

function advanceAuthGeneration(token: string | null, renewed = false): void {
	decisionLogin = token ? loginId(renewed) : "";
	authSnapshot = Object.freeze({
		generation: authSnapshot.generation + 1,
		hasToken: !!token,
		userId: null,
	});
}

function observeToken(token: string | null, renewed = false): void {
	if (observedToken === token) return;
	const initialized = observedToken !== undefined;
	observedToken = token;
	if (initialized) clearCurrentUserCache();
	if (initialized || token) advanceAuthGeneration(token, renewed);
	if (!initialized) notifiedGeneration = authSnapshot.generation;
}

function notifyAuth(): void {
	for (const listener of authListeners) {
		try {
			listener();
		} catch {
			// A failing observer must never break authentication itself.
		}
	}
}

export function getAuthSnapshot(): AuthSnapshot {
	// A storage event is asynchronous. Check the stored value before accepting a
	// response as current, even if the event from the other tab has not arrived.
	observeToken(getToken() || null);
	return authSnapshot;
}

function getSessionRequestGeneration(token: string | null, headers: Headers): number | undefined {
	observeToken(token || null);
	const sent = headers.get("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
	return token && token === sent ? authSnapshot.generation : undefined;
}

function publishTokenChange(token: string | null): void {
	if (notifiedGeneration === authSnapshot.generation) return;
	notifiedGeneration = authSnapshot.generation;
	notifyTokenChange(token);
	notifyAuth();
}

function onStorage(event: StorageEvent): void {
	if (event.key !== TOKEN_KEY && event.key !== null) return;
	try {
		if (event.storageArea && event.storageArea !== localStorage) return;
	} catch {
		return;
	}
	const token = getToken() || null;
	observeToken(token);
	// Even if another tab has already switched back, a real storage change
	// breaks the lifetime of the credential used for in-flight requests.
	if (
		notifiedGeneration === authSnapshot.generation &&
		((event.key === TOKEN_KEY && event.oldValue !== event.newValue) ||
			(event.key === null && event.storageArea && token))
	) {
		clearCurrentUserCache();
		advanceAuthGeneration(token);
	}
	publishTokenChange(token);
}

function listenForStorageChanges(): void {
	if (typeof window === "undefined" || storageWindow === window) return;
	storageWindow?.removeEventListener("storage", onStorage);
	storageWindow = window;
	storageWindow.addEventListener("storage", onStorage);
}

export function subscribeAuth(listener: () => void): () => void {
	listenForStorageChanges();
	authListeners.add(listener);
	return () => authListeners.delete(listener);
}

export function confirmAuthUser(generation: number, userId: string): void {
	const current = getAuthSnapshot();
	if (
		!current.hasToken ||
		current.generation !== generation ||
		typeof userId !== "string" ||
		!userId ||
		current.userId === userId
	)
		return;
	authSnapshot = Object.freeze({ ...current, userId });
	notifyAuth();
}

/** Subscribe to token changes. Returns an unsubscribe function. */
export function onTokenChange(listener: TokenChangeListener): () => void {
	listenForStorageChanges();
	tokenChangeListeners.add(listener);
	return () => tokenChangeListeners.delete(listener);
}

function notifyTokenChange(token: string | null): void {
	for (const listener of tokenChangeListeners) {
		try {
			listener(token);
		} catch {
			// A failing observer must never break authentication itself.
		}
	}
}

export function getToken(): string | null {
	try {
		const token = typeof localStorage === "undefined" ? null : localStorage.getItem(TOKEN_KEY);
		if (!token) clearCurrentUserCache();
		return token;
	} catch {
		// Storage can be unavailable in embedded/private contexts and pre-rendered consumers.
		clearCurrentUserCache();
		return null;
	}
}

/** Persist a token and return the generation assigned before notifying observers. */
export function setToken(token: string): number {
	// Compare first so a no-op write does not announce a change: hydration paths re-assert
	// the current value, and the bridge would otherwise send a redundant message.
	observeToken(localStorage.getItem(TOKEN_KEY) || null);
	localStorage.setItem(TOKEN_KEY, token);
	observeToken(token || null, true);
	const generation = authSnapshot.generation;
	publishTokenChange(token || null);
	return generation;
}

export function clearToken(): void {
	clearCurrentUserCache();
	observeToken(localStorage.getItem(TOKEN_KEY) || null);
	localStorage.removeItem(TOKEN_KEY);
	localStorage.removeItem(DECISION_LOGIN_KEY);
	observeToken(null);
	publishTokenChange(null);
}

/**
 * Sign out: revoke the stored session on the server, then forget it locally.
 *
 * The revocation is fire-and-forget with `keepalive`, because callers navigate away
 * immediately. If it never arrives, the session still expires on its own.
 */
export function endSession(): Promise<void> {
	const token = getToken();
	// Clear synchronously so no new queries can race logout; revocation is bounded
	// and cleanup runs even when the backend closes RTC before returning headers.
	clearToken();
	if (!token) return Promise.resolve();
	return businessTransport
		.request(apiUrl("/api/auth/logout"), {
			method: "POST",
			headers: { Authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(3_000),
			keepalive: true,
		})
		.then(
			() => {},
			() => {},
		);
}

/**
 * Resolve a rooted, app-relative API path against the mount prefix.
 *
 * Only a `/api…` input is rewritten, and that predicate is what makes this
 * idempotent rather than a trap:
 *   - at the root, `apiBase()` is `/api`, so an already-built URL is `/api/x` — and
 *     `apiUrl("/api/x")` returns `/api/x` unchanged;
 *   - under a prefix, an already-built URL is `/proxy/7778/api/x`, which does not
 *     match `/api` and is therefore left alone.
 *
 * Anything else (absolute URL, `URL` object, blob/data URI) passes through untouched:
 * those are not ours to reinterpret.
 */
function resolveApiInput(input: string | URL): string | URL {
	if (typeof input !== "string") return input;
	if (input !== "/api" && !input.startsWith("/api/") && !input.startsWith("/api?")) return input;
	return apiUrl(input);
}

/**
 * Authenticated `fetch` for the call sites that cannot use `request` (binary
 * bodies, SSE streams, FormData uploads, callers that need the raw `Response`).
 *
 * Centralizing the Authorization header means a new call site is correct by default.
 *
 * It also resolves rooted `/api/…` paths against the app's mount prefix, so the
 * dozens of existing call sites that spell the path as a literal keep working when
 * NarraFork is served from a subpath. That is a rewrite rather than a lint rule
 * because a missed call site fails only under a prefix, where it reaches the proxy's
 * own root and returns HTML — reported as a parse error, not a wrong URL.
 */
export async function authorizedFetch(input: string | URL, init?: RequestInit): Promise<Response> {
	input = resolveApiInput(input);
	const token = getToken();
	const headers = new Headers(init?.headers);
	if (token && !headers.has("Authorization")) {
		headers.set("Authorization", `Bearer ${token}`);
	}
	const sessionGeneration = getSessionRequestGeneration(token, headers);
	const response = await businessTransport.request(String(input), { ...init, headers });
	return recordResponseGeneration(response, sessionGeneration);
}

// Only the original Response proves its request's credential generation. No
// credentials or tracking properties are added to the returned Response.
const responseGenerations = new WeakMap<Response, number>();

function recordResponseGeneration(response: Response, generation: number | undefined): Response {
	if (response.status === 401 && generation !== undefined) {
		responseGenerations.set(response, generation);
	}
	return response;
}

/**
 * Discard the stored token only when a 401 actually means the session is gone.
 *
 * Plenty of 401s are unrelated to the caller's session: a wrong TOTP code while
 * disabling two-factor auth, a failed passkey ceremony, an OAuth-only endpoint
 * rejecting a session token, or the consent page reporting `login_required` for a
 * different principal. Treating those as logout was what made NarraFork appear
 * to sign users out at random.
 */
function clearTokenIfSessionInvalid(
	data: Record<string, unknown> | null,
	generation: number | undefined,
): void {
	if (generation === undefined || !isSessionInvalidResponse(data)) return;
	const current = getAuthSnapshot();
	if (current.hasToken && generation === current.generation) clearToken();
}

/**
 * 401 handling for call sites that fetch binary assets (avatars, uploaded
 * images, notification sounds) and discard the error body. They still need the
 * error code to tell a dead session apart from an unrelated authorization
 * failure, so the body is parsed here and thrown away. Raw fetches or rebuilt
 * responses must supply the generation captured when the request was sent.
 */
export async function clearTokenOnSessionFailure(
	response: Response,
	generation = responseGenerations.get(response),
): Promise<void> {
	if (response.status !== 401 || generation === undefined) return;
	const data = await readErrorData(response, "Unauthorized").catch(() => null);
	clearTokenIfSessionInvalid(data, generation);
}

function tryParseJson(raw: string): unknown | null {
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

function isJsonResponse(response: Response): boolean {
	return response.headers.get("content-type")?.toLowerCase().includes("json") ?? false;
}

function toErrorData(value: unknown, fallback: string): Record<string, unknown> {
	if (value && typeof value === "object" && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return { error: typeof value === "string" && value ? value : fallback };
}

export function getErrorMessage(data: Record<string, unknown>, fallback: string): string {
	for (const key of ["reason", "message", "error"]) {
		const value = data[key];
		if (typeof value === "string" && value.trim()) return value;
	}
	const nestedError = data.error;
	if (nestedError && typeof nestedError === "object" && !Array.isArray(nestedError)) {
		const nestedMessage = (nestedError as Record<string, unknown>).message;
		if (typeof nestedMessage === "string" && nestedMessage.trim()) return nestedMessage;
	}
	const code = data.code;
	if (typeof code === "string" && code.trim()) return code;
	return fallback;
}

async function readResponseTextPreview(
	response: Response,
	maxChars = MAX_RESPONSE_TEXT_PREVIEW_CHARS,
): Promise<{ text: string; truncated: boolean }> {
	const reader = response.body?.getReader();
	if (!reader) {
		const text = await response.text();
		return text.length > maxChars
			? { text: text.slice(0, maxChars), truncated: true }
			: { text, truncated: false };
	}

	const decoder = new TextDecoder();
	let text = "";
	let truncated = false;
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			text += decoder.decode(value, { stream: true });
			if (text.length >= maxChars) {
				text = text.slice(0, maxChars);
				truncated = true;
				break;
			}
		}
		if (!truncated) text += decoder.decode();
	} finally {
		if (truncated) await reader.cancel().catch(() => {});
	}
	return { text, truncated };
}

async function readBoundedResponseText(
	response: Response,
	maxResponseBytes: number,
	onResponseBytes?: (bytes: number) => void,
): Promise<string> {
	const limit = Math.max(0, Math.trunc(maxResponseBytes));
	const tooLarge = () =>
		new ApiError("Response exceeds byte budget", 413, { code: "RESPONSE_TOO_LARGE" });
	if (Number(response.headers.get("content-length")) > limit) {
		void response.body?.cancel().catch(() => {});
		throw tooLarge();
	}
	const reader = response.body?.getReader();
	if (!reader) {
		onResponseBytes?.(0);
		return "";
	}
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = "";
	try {
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) break;
			bytes += chunk.value.byteLength;
			if (bytes > limit) {
				void reader.cancel().catch(() => {});
				throw tooLarge();
			}
			text += decoder.decode(chunk.value, { stream: true });
		}
		text += decoder.decode();
	} finally {
		reader.releaseLock();
	}
	onResponseBytes?.(bytes);
	return text;
}

async function readErrorData(
	response: Response,
	fallback: string,
	boundedText?: string,
): Promise<Record<string, unknown>> {
	if (isJsonResponse(response)) {
		const parsed =
			boundedText === undefined
				? await response.json().catch(() => null)
				: tryParseJson(boundedText);
		return toErrorData(parsed, fallback);
	}
	const { text, truncated } =
		boundedText === undefined
			? await readResponseTextPreview(response)
			: {
					text: boundedText.slice(0, MAX_RESPONSE_TEXT_PREVIEW_CHARS),
					truncated: boundedText.length > MAX_RESPONSE_TEXT_PREVIEW_CHARS,
				};
	const value = truncated ? `${text}\n…` : (tryParseJson(text) ?? text);
	return toErrorData(value, fallback);
}

export async function readFetchError(
	response: Response,
	fallback = response.statusText || "Request failed",
	generation = responseGenerations.get(response),
): Promise<{ message: string; data: Record<string, unknown> }> {
	const data = await readErrorData(response, fallback);
	// The error code lives in the body, so the session verdict has to wait until
	// the body is parsed rather than branching on the status alone.
	if (response.status === 401) {
		clearTokenIfSessionInvalid(data, generation);
	}
	return { message: getErrorMessage(data, fallback), data };
}

export async function readFetchErrorMessage(
	response: Response,
	fallback = response.statusText || "Request failed",
	generation?: number,
): Promise<string> {
	return (await readFetchError(response, fallback, generation)).message;
}

export interface RequestOptions {
	signal?: AbortSignal;
	maxResponseBytes?: number;
}

/** Accept React Query contexts too, but forward only supported transport options. */
export function pickRequestOptions(opts?: object): RequestOptions {
	const candidate = opts as { signal?: unknown; maxResponseBytes?: unknown } | undefined;
	const options: RequestOptions = {};
	if (candidate?.signal instanceof AbortSignal) options.signal = candidate.signal;
	if (
		typeof candidate?.maxResponseBytes === "number" &&
		Number.isFinite(candidate.maxResponseBytes)
	) {
		options.maxResponseBytes = candidate.maxResponseBytes;
	}
	return options;
}

export async function request<T>(
	path: string,
	options?: RequestInit & {
		signal?: AbortSignal;
		maxResponseBytes?: number;
		onResponseBytes?: (bytes: number) => void;
	},
): Promise<T> {
	const { maxResponseBytes, onResponseBytes, ...fetchOptions } = options ?? {};
	const headers: Record<string, string> =
		options?.headers instanceof Headers || Array.isArray(options?.headers)
			? Object.fromEntries(new Headers(options.headers))
			: { ...options?.headers };
	if (options?.body) {
		headers["Content-Type"] = "application/json";
	}
	const token = getToken();
	if (token && !new Headers(headers).has("Authorization")) {
		headers.Authorization = `Bearer ${token}`;
	}
	const generation = getSessionRequestGeneration(token, new Headers(headers));
	const response = await businessTransport.request(apiUrl(path), { ...fetchOptions, headers });
	// Apply the same byte budget before parsing either success or error bodies.
	const boundedText =
		maxResponseBytes == null
			? undefined
			: await readBoundedResponseText(response, maxResponseBytes, onResponseBytes);
	if (response.status === 401) {
		const error = await readErrorData(response, "Unauthorized", boundedText);
		clearTokenIfSessionInvalid(error, generation);
		throw new ApiError(getErrorMessage(error, "Unauthorized"), 401, error);
	}
	if (!response.ok) {
		const error = await readErrorData(
			response,
			response.statusText || "Request failed",
			boundedText,
		);
		throw new ApiError(getErrorMessage(error, "Request failed"), response.status, error);
	}
	if (boundedText !== undefined) {
		const parsed = tryParseJson(boundedText);
		if (parsed !== null) return parsed as T;
		throw new ApiError("Invalid response", response.status);
	}
	if (isJsonResponse(response)) {
		const parsed = await response.json().catch(() => null);
		if (parsed !== null) return parsed as T;
		throw new ApiError("Invalid response", response.status, { error: "Invalid response" });
	}
	const { text, truncated } = await readResponseTextPreview(response);
	const parsed = truncated ? null : tryParseJson(text);
	if (parsed !== null) return parsed as T;
	const errorText = truncated ? `${text}\n…` : text;
	throw new ApiError(errorText || "Invalid response", response.status, { error: errorText });
}

interface UploadProgressOptions {
	headers?: Record<string, string>;
	onProgress?: (fraction: number) => void;
	signal?: AbortSignal;
}

/** XHR exposes upload progress; return a standard Response for API error handling. */
function postWithProgress(
	url: string,
	body: Blob | FormData,
	options?: UploadProgressOptions,
): Promise<Response> {
	const sessionGeneration = getSessionRequestGeneration(getToken(), new Headers(options?.headers));
	return businessTransport
		.upload(String(resolveApiInput(url)), body, options)
		.then((response) => recordResponseGeneration(response, sessionGeneration))
		.catch((error: unknown) => {
			if (error instanceof DOMException && error.name === "AbortError") {
				throw new ApiError("Upload cancelled", 0, { code: "UPLOAD_ABORTED" });
			}
			if (error instanceof ApiError) throw error;
			throw new ApiError(error instanceof Error ? error.message : "Network request failed", 0);
		});
}

/** Let the browser choose the multipart Content-Type and boundary. */
export function postFormDataWithProgress(
	url: string,
	formData: FormData,
	options?: UploadProgressOptions,
): Promise<Response> {
	return postWithProgress(url, formData, options);
}

/** Raw attachments retain the caller's Content-Type. */
export function postBodyWithProgress(
	url: string,
	body: Blob,
	options?: UploadProgressOptions,
): Promise<Response> {
	return postWithProgress(url, body, options);
}

/**
 * Whether an error represents a user-initiated cancellation (AbortSignal) rather
 * than a real failure. Covers both the XHR upload path (ApiError code) and
 * fetch's native `AbortError` so callers can suppress error toasts uniformly.
 */
export function isAbortError(err: unknown): boolean {
	if (err instanceof DOMException && err.name === "AbortError") return true;
	if (err instanceof ApiError && err.data?.code === "UPLOAD_ABORTED") return true;
	return false;
}
