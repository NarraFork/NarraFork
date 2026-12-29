import { createHash, randomBytes } from "node:crypto";
import type { QuotaSnapshot } from "@shared/quota-snapshot";
import {
	parseTokenDanceRecoveryAction,
	selectTokenDanceProtocol,
	TOKENDANCE_APP_URL,
	TOKENDANCE_ORIGIN,
	TOKENDANCE_PREFIX,
	type TokenDanceBalance,
	type TokenDanceCatalogModel,
	type TokenDanceDraftRestore,
	type TokenDanceDraftSnapshot,
	type TokenDanceLoginChoice,
	type TokenDanceOAuthComplete,
	type TokenDanceOAuthStart,
	type TokenDancePaymentCreate,
	type TokenDancePaymentSession,
	type TokenDancePublicConnection,
	type TokenDanceRecoveryAction,
} from "@shared/tokendance";
import type { ToolResultImagesMode } from "@shared/tool-result-images";
import { clearKeyCooldown } from "../lib/agent/pooled-provider";
import { maskSecretValues } from "../lib/agent/request-dump";
import { normalizeConfiguredOrigins, resolveAllowedCorsOrigin } from "../lib/cors-origin";
import type { Credential } from "../lib/credential-store";
import { AppError } from "../lib/errors";
import { rewriteConnectionOverrides } from "../lib/model-catalog";
import { OutboundProxyConfigurationError } from "../lib/net/outbound-fetch";
import { proxiedFetch } from "../lib/net/proxied-fetch";
import type { UsageSubject } from "../lib/provider-key-subjects";
import {
	getProviderKeyStore,
	isTokenDanceLoginKey,
	TOKENDANCE_KEY_OWNER,
	tokenDanceLoginAccount,
	withProviderKey,
} from "../lib/provider-keys";
import { saveSettings, settings, type TokenDanceSettings } from "../lib/settings";
import { settingsUpdateLock } from "../lib/settings/write-lock";
import { legacyQuotaNetworkCompatible, quotaNetworkIdentity } from "../lib/sourcing/quota-identity";
import {
	importLegacyQuotaCache,
	quotaStore,
	STREAM_QUOTA_SOURCE,
} from "../lib/sourcing/quota-store";
import { registerTokenDanceRuntime } from "../lib/tokendance-runtime";

registerTokenDanceRuntime({
	setTokenDanceRecoveryAction,
	getTokenDanceRuntimeConfig,
	assertTokenDanceConnection,
	registerTokenDanceRequest,
	getTokenDanceCatalogModels,
});

const billingInstance = randomBytes(16).toString("hex");
const BALANCE_TTL = 30_000;
const PAYMENT_TTL = 24 * 60 * 60_000;
const PAYMENT_FINAL_QUERY_GRACE = 10 * 60_000;
interface BalanceCache {
	generation: number;
	identity: string;
	attemptedAt: number;
	task?: Promise<TokenDanceBalance>;
}
interface PaymentEntry {
	owner: string;
	/** Immutable portal identity captured before the create request. */
	config: NonNullable<ReturnType<typeof getTokenDanceRuntimeConfig>>;
	generation: number;
	amount: number;
	retireAt: number;
	task?: Promise<TokenDancePaymentSession>;
	session?: TokenDancePaymentSession;
	poll?: Promise<void>;
	polledAt: number;
	finalChecked?: boolean;
	finalError?: boolean;
}
const balanceCaches = new Map<string, BalanceCache>();
type PersistedBalance = Pick<
	TokenDanceBalance,
	"credits" | "creditsUsed" | "balance" | "updatedAt"
>;

function parsePersistedBalance(raw: unknown): PersistedBalance | null {
	const value = record(raw);
	if (
		!value ||
		![value.credits, value.creditsUsed, value.balance, value.updatedAt].every(
			Number.isSafeInteger,
		) ||
		(value.credits as number) - (value.creditsUsed as number) !== value.balance
	)
		return null;
	return {
		credits: value.credits as number,
		creditsUsed: value.creditsUsed as number,
		balance: value.balance as number,
		updatedAt: value.updatedAt as number,
	};
}

export type TokenDanceSubject = UsageSubject<TokenDanceSettings>;

function balanceSubject(credentialId?: string): TokenDanceSubject | undefined {
	const config = getTokenDanceRuntimeConfig();
	if (!config) return undefined;
	const keys = getProviderKeyStore().list(TOKENDANCE_KEY_OWNER);
	const login = credentialId === undefined ? loginConfig() : undefined;
	const key =
		credentialId === undefined
			? keys.find((entry) => entry.apiKey === login?.apiKey)
			: keys.find((entry) => entry.id === credentialId);
	return key && !key.disabled
		? { id: key.id, providerId: TOKENDANCE_PREFIX, config: withProviderKey(config, key) }
		: undefined;
}

export function tokenDanceQuotaIdentity(config: TokenDanceSettings): string {
	return JSON.stringify([
		config.apiKey,
		config.generation,
		quotaNetworkIdentity(config, settings.proxy),
	]);
}

function tokenDanceSnapshot(
	value: TokenDanceBalance,
	fetchedAt: number,
	error?: string,
): QuotaSnapshot {
	return {
		fetchedAt,
		...(error ? { error } : {}),
		scope: "wallet",
		windows: [],
		balances:
			value.balance === null || value.credits === null
				? []
				: [
						{
							unit: "CNY",
							remaining: value.balance / 1_000_000,
							total: value.credits / 1_000_000,
						},
					],
		detail: value,
	};
}

function restoreSnapshot(snapshot: QuotaSnapshot): QuotaSnapshot | null {
	const value = record(snapshot.detail);
	const persisted = parsePersistedBalance(value);
	if (!value || !persisted) return null;
	return tokenDanceSnapshot(
		{
			generation: Number.isSafeInteger(value.generation) ? (value.generation as number) : 0,
			...persisted,
			loading: false,
			hasError: !!snapshot.error,
			...(parseTokenDanceRecoveryAction(value.recoveryAction)
				? { recoveryAction: parseTokenDanceRecoveryAction(value.recoveryAction) }
				: {}),
		},
		snapshot.fetchedAt,
		snapshot.error,
	);
}

let legacyImported = false;
function importLegacyBalance(): void {
	if (legacyImported) return;
	const config = getTokenDanceRuntimeConfig();
	if (!config) return;
	const subjects = getProviderKeyStore()
		.list(TOKENDANCE_KEY_OWNER)
		.map((key) => ({
			id: key.id,
			config: withProviderKey(config, key),
		}));
	if (!subjects.length) return;
	legacyImported = true;
	// The old file names one balance, not a portal login. Check all actual secrets
	// before consuming it so a different/manual key's first read cannot discard it.
	const compatible = subjects.filter((subject) =>
		legacyQuotaNetworkCompatible(subject.config, {
			proxyAndTlsCovered: false,
			globalProxy: settings.proxy,
		}),
	);
	void importLegacyQuotaCache(
		"tokendance-balance.json",
		parsePersistedBalance,
		compatible.map((subject) => ({
			legacyKey: TOKENDANCE_PREFIX,
			id: subject.id,
			identity: JSON.stringify([subject.config.apiKey, subject.config.generation]),
			storeIdentity: tokenDanceQuotaIdentity(subject.config),
		})),
		(value) =>
			tokenDanceSnapshot(
				{
					generation: config.generation,
					...value,
					loading: false,
					hasError: false,
				},
				value.updatedAt ?? 0,
			),
	);
}
// Includes failed/uncertain creates: retrying the same confirmed request never POSTs twice.
const payments = new Map<string, PaymentEntry>();
const TTL = 10 * 60_000;
const MAX_SNAPSHOT = 1024 * 1024;
const MAX_SNAPSHOTS = 8 * MAX_SNAPSHOT;
interface Flow {
	owner: string;
	verifier?: string;
	expiresAt: number;
	generation: number;
	status: TokenDanceDraftRestore["status"];
	snapshot?: TokenDanceDraftSnapshot;
	bytes: number;
	controller?: AbortController;
	loginChoice?: TokenDanceLoginChoice;
	/** Detect an edited/deleted/reassigned chosen slot before changing any credential. */
	replacementFingerprint?: string;
}
const flows = new Map<string, Flow>();
const requests = new Set<AbortController>();
let models: TokenDanceCatalogModel[] = [];
let modelsGeneration = -1;
let recoveryAction: TokenDanceRecoveryAction | undefined;

function fail(message: string, status = 400, action?: TokenDanceRecoveryAction): AppError {
	return Object.assign(new AppError(message, status, "TOKENDANCE_ERROR"), {
		extra: action ? { recoveryAction: action } : undefined,
	});
}
function assertNoPrefixConflict(): void {
	const providers = [
		...(settings.customApiProviders ?? []),
		...(settings.openaiProviders ?? []),
		...(settings.anthropicProviders ?? []),
		...(settings.geminiProviders ?? []),
		...(settings.nugProviders ?? []),
	];
	if (providers.some((provider) => provider.prefix === "tokendance")) {
		throw new AppError(
			"Rename the existing custom provider prefix tokendance before connecting TokenDance",
			409,
			"TOKENDANCE_PREFIX_CONFLICT",
		);
	}
}
function assertGeneration(expected: number): void {
	if (!settings.tokendance?.apiKey || generation() !== expected) {
		throw fail("TokenDance connection changed", 409);
	}
}
function normalizeCatalog(entries: unknown): TokenDanceCatalogModel[] {
	if (!Array.isArray(entries)) return [];
	const next: TokenDanceCatalogModel[] = [];
	let bytes = 0;
	const seen = new Set<string>();
	for (const entry of entries.slice(0, 10_000)) {
		const model = record(entry);
		if (
			!model ||
			typeof model.id !== "string" ||
			!/^[!-~]+$/.test(model.id) ||
			model.id.length > 512 ||
			(!!settings.tokendance?.apiKey &&
				model.id.length >= settings.tokendance.apiKey.length &&
				maskSecretValues(model.id, [settings.tokendance.apiKey]) !== model.id) ||
			seen.has(model.id) ||
			!Array.isArray(model.supported_protocols) ||
			model.supported_protocols.length > 64 ||
			!model.supported_protocols.every((p) => typeof p === "string") ||
			!selectTokenDanceProtocol(model.supported_protocols)
		)
			continue;
		const item: TokenDanceCatalogModel = {
			id: model.id,
			name: typeof model.name === "string" ? model.name.slice(0, 512) : model.id,
			context_length:
				typeof model.context_length === "number" &&
				Number.isSafeInteger(model.context_length) &&
				model.context_length > 0
					? model.context_length
					: 0,
			supported_protocols: [
				...new Set(
					model.supported_protocols.filter((p) =>
						[
							"openai:responses",
							"anthropic:messages",
							"openai:chat-completions",
							"gemini:generate-content",
						].includes(p),
					),
				),
			],
		};
		const secret = settings.tokendance?.apiKey;
		if (secret) {
			if (item.name.length >= secret.length) item.name = maskSecretValues(item.name, [secret]);
			item.supported_protocols = item.supported_protocols.filter(
				(protocol) =>
					protocol.length < secret.length || maskSecretValues(protocol, [secret]) === protocol,
			);
			if (!selectTokenDanceProtocol(item.supported_protocols)) continue;
		}
		bytes += Buffer.byteLength(JSON.stringify(item));
		if (bytes > MAX_SNAPSHOT || next.length >= 1000) break;
		seen.add(item.id);
		next.push(item);
	}
	return next;
}
function generation(): number {
	return settings.tokendance?.generation ?? 0;
}
function cleanup(): void {
	for (const [key, entry] of payments) {
		if (entry.retireAt <= Date.now()) {
			payments.delete(key);
		}
	}
	for (const [id, flow] of flows) {
		if (flow.expiresAt <= Date.now()) {
			flow.controller?.abort();
			flows.delete(id);
		}
	}
}
const cleanupTimer = setInterval(cleanup, 60_000);
cleanupTimer.unref();

export function getTokenDanceRuntimeConfig():
	| {
			apiKey: string;
			generation: number;
			disabled: boolean;
			toolResultImages?: ToolResultImagesMode;
	  }
	| undefined {
	const config = settings.tokendance;
	return config?.apiKey
		? {
				apiKey: config.apiKey,
				generation: config.generation,
				disabled: config.disabled,
				toolResultImages: config.toolResultImages,
			}
		: undefined;
}
export function getTokenDanceCatalogModels(): TokenDanceCatalogModel[] {
	if (!getTokenDanceRuntimeConfig()) return [];
	if (modelsGeneration !== generation()) {
		models = normalizeCatalog(settings.tokendance?.models ?? []);
		modelsGeneration = generation();
	}
	return structuredClone(models);
}
export function setTokenDanceRecoveryAction(
	action: TokenDanceRecoveryAction | undefined,
	expected: number,
	apiKey?: string,
): boolean {
	const login = loginConfig();
	if (!login || generation() !== expected || (apiKey && apiKey !== login.apiKey)) return false;
	recoveryAction = parseTokenDanceRecoveryAction(action);
	return true;
}
export function getTokenDanceConnection(): TokenDancePublicConnection {
	const keys = getProviderKeyStore().list(TOKENDANCE_KEY_OWNER);
	const logins = keys.filter(isTokenDanceLoginKey);
	const login = loginConfig(logins);
	const unboundKeys =
		keys.length && !logins.length
			? keys.map((key) => ({ id: key.id, label: key.label || key.id }))
			: undefined;
	return {
		connected: !!settings.tokendance?.apiKey,
		toolResultImages: settings.tokendance?.toolResultImages,
		name: "TokenDance",
		billingInstance,
		billingLoginAvailable: !!login && !login.disabled,
		disabled: settings.tokendance?.disabled ?? false,
		generation: generation(),
		models: getTokenDanceCatalogModels(),
		...(recoveryAction && login ? { recoveryAction } : {}),
		...(unboundKeys ? { unboundKeys } : {}),
	};
}
export function assertTokenDanceConnection(expected: number, apiKey?: string): void {
	const config = getTokenDanceRuntimeConfig();
	if (!config || config.disabled || config.generation !== expected) {
		throw fail("TokenDance connection changed or is disabled", 409);
	}
	if (apiKey) {
		const keys = getProviderKeyStore().list(TOKENDANCE_KEY_OWNER);
		if (
			keys.length
				? !keys.some((key) => key.apiKey === apiKey && !key.disabled)
				: config.apiKey !== apiKey
		) {
			throw fail("TokenDance credential changed or is disabled", 409);
		}
	}
}
export function registerTokenDanceRequest(
	controller: AbortController,
	expected: number,
	apiKey?: string,
): () => void {
	assertTokenDanceConnection(expected, apiKey);
	requests.add(controller);
	return () => requests.delete(controller);
}

async function untilAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) throw fail("TokenDance request cancelled", 502);
	let abort!: () => void;
	const cancelled = new Promise<never>((_resolve, reject) => {
		abort = () => reject(fail("TokenDance request cancelled", 502));
		signal.addEventListener("abort", abort, { once: true });
	});
	try {
		return await Promise.race([promise, cancelled]);
	} finally {
		signal.removeEventListener("abort", abort);
	}
}
async function boundedJson(
	url: string,
	init: RequestInit,
	limit: number,
	controller: AbortController,
): Promise<{ ok: boolean; body: unknown; action?: TokenDanceRecoveryAction }> {
	const timer = setTimeout(() => controller.abort(), 30_000);
	try {
		const response = await untilAbort(
			proxiedFetch(url, { ...init, signal: controller.signal, redirect: "error" }),
			controller.signal,
		);
		const action = parseTokenDanceRecoveryAction(
			response.headers.get("TokenDance-Recovery-Action"),
		);
		// Recovery is determined by the header, not by whether an error body can be read.
		// We never expose error bodies here, so cancel them instead of waiting or buffering.
		if (!response.ok) {
			void response.body?.cancel().catch(() => {});
			return { ok: false, body: undefined, action };
		}
		if (Number(response.headers.get("content-length")) > limit) {
			void response.body?.cancel().catch(() => {});
			throw fail("TokenDance response exceeds size limit", 502);
		}
		const reader = response.body?.getReader();
		const chunks: Uint8Array[] = [];
		let size = 0;
		if (reader) {
			try {
				while (true) {
					const { done, value } = await untilAbort(reader.read(), controller.signal);
					if (done) break;
					size += value.byteLength;
					if (size > limit) {
						void reader.cancel().catch(() => {});
						throw fail("TokenDance response exceeds size limit", 502);
					}
					chunks.push(value);
				}
			} finally {
				reader.releaseLock();
			}
		}
		return {
			ok: response.ok,
			body: response.ok ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined,
			action: parseTokenDanceRecoveryAction(response.headers.get("TokenDance-Recovery-Action")),
		};
	} catch (error) {
		if (error instanceof OutboundProxyConfigurationError) throw fail(error.message, 502);
		throw fail("TokenDance request failed; retry or reauthorize", 502);
	} finally {
		clearTimeout(timer);
	}
}
function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}
export function validateTokenDanceSnapshot(value: unknown): TokenDanceDraftSnapshot | undefined {
	if (value === undefined) return undefined;
	const input = record(value);
	if (
		!input ||
		!record(input.draft) ||
		!record(input.baseline) ||
		(input.addPage !== undefined && !record(input.addPage)) ||
		Object.keys(input).some((key) => !["draft", "baseline", "addPage"].includes(key))
	) {
		throw fail("Invalid draft snapshot");
	}
	const stack: { value: unknown; depth: number }[] = [{ value: input, depth: 0 }];
	let nodes = 0;
	while (stack.length) {
		const item = stack.pop();
		if (!item) break;
		if (++nodes > 100_000 || item.depth > 64) throw fail("Draft snapshot is too complex", 413);
		if (settings.tokendance?.apiKey && item.value === settings.tokendance.apiKey) {
			throw fail("TokenDance credentials must be excluded from draft snapshots");
		}
		const entries = Array.isArray(item.value)
			? item.value.map((value, index) => [String(index), value] as const)
			: record(item.value)
				? Object.entries(item.value as Record<string, unknown>)
				: [];
		if (entries.length + nodes + stack.length > 100_000)
			throw fail("Draft snapshot is too complex", 413);
		for (const [key, child] of entries) {
			// Reject platform credential/config fields, not model-reference maps or custom headers.
			const field = key.replace(/[-_]/g, "").toLowerCase();
			if (
				/^(tokendance(?:apikey|key|credentials?|connection|oauth|token)?|(?:apikey|credentials?|token)tokendance)$/.test(
					field,
				)
			)
				throw fail("TokenDance fields must be excluded from draft snapshots");
			stack.push({ value: child, depth: item.depth + 1 });
		}
	}
	const serialized = JSON.stringify(input);
	if (Buffer.byteLength(serialized) > MAX_SNAPSHOT) throw fail("Draft snapshot exceeds 1 MiB", 413);
	return JSON.parse(serialized) as TokenDanceDraftSnapshot;
}
export function validateTokenDanceCallback(
	callbackUrl: string,
	requestUrl: string,
	origin?: string,
	fetchSite?: string,
): URL {
	let callback: URL;
	try {
		callback = new URL(callbackUrl);
	} catch {
		throw new AppError("Invalid callback URL", 400, "TOKENDANCE_CALLBACK_INVALID");
	}
	const self = new URL(requestUrl);
	const selfOrigin = self.origin;
	const configured = normalizeConfiguredOrigins(settings.server.allowedOrigins);
	const caller = origin ?? selfOrigin;
	// Browser-generated Fetch Metadata survives proxies that rewrite Host. Web pages
	// cannot set Sec-* headers; non-browser callers still require an admin session.
	// Never accept same-site/cross-site/none or infer trust from forwarded headers.
	const browserSameOrigin = !!origin && fetchSite === "same-origin";
	// A TLS-terminating proxy may preserve the public Host while using HTTP upstream.
	// Permit only this same-authority upgrade; never infer hosts from forwarded headers.
	let tlsUpgrade = false;
	try {
		const publicOrigin = new URL(caller);
		tlsUpgrade =
			self.protocol === "http:" &&
			publicOrigin.protocol === "https:" &&
			publicOrigin.host === self.host;
	} catch {
		/* malformed origin is rejected below */
	}
	if (
		!["http:", "https:"].includes(callback.protocol) ||
		callback.username ||
		callback.password ||
		callback.search ||
		callback.hash ||
		callback.origin !== caller ||
		(!browserSameOrigin &&
			!tlsUpgrade &&
			!resolveAllowedCorsOrigin(caller, { selfOrigin, configured })) ||
		!callback.pathname.endsWith("/settings/providers/tokendance/callback")
	) {
		throw new AppError(
			"Callback must be the first-party TokenDance settings callback",
			400,
			"TOKENDANCE_CALLBACK_INVALID",
		);
	}
	return callback;
}
export function startTokenDanceOAuth(
	owner: string,
	callback: URL,
	draftSnapshot?: unknown,
	loginChoice?: TokenDanceLoginChoice,
): TokenDanceOAuthStart {
	cleanup();
	assertNoPrefixConflict();
	const keys = getProviderKeyStore().list(TOKENDANCE_KEY_OWNER);
	const needsChoice = keys.length > 0 && !keys.some(isTokenDanceLoginKey);
	if (needsChoice && !loginChoice) {
		throw fail("Choose an old login key to replace, or explicitly keep all existing keys", 409);
	}
	if (loginChoice && (!needsChoice || !["add", "replace"].includes(loginChoice.mode))) {
		throw fail("TokenDance login choice is no longer applicable", 409);
	}
	const replacement =
		loginChoice?.mode === "replace"
			? keys.find((key) => key.id === loginChoice.credentialId)
			: undefined;
	if (loginChoice?.mode === "replace" && !replacement) {
		throw fail("The selected TokenDance key no longer belongs to this connection", 409);
	}
	const snapshot = validateTokenDanceSnapshot(draftSnapshot);
	const bytes = snapshot ? Buffer.byteLength(JSON.stringify(snapshot)) : 0;
	if (
		flows.size >= 100 ||
		[...flows.values()].filter((flow) => flow.owner === owner).length >= 10
	) {
		throw fail("Too many pending TokenDance authorization flows", 429);
	}
	if ([...flows.values()].reduce((sum, flow) => sum + flow.bytes, 0) + bytes > MAX_SNAPSHOTS) {
		throw fail("Draft snapshot storage is full", 413);
	}
	const flowId = randomBytes(32).toString("base64url");
	const verifier = randomBytes(32).toString("base64url");
	const expiresAt = Date.now() + TTL;
	flows.set(flowId, {
		owner,
		verifier,
		expiresAt,
		generation: generation(),
		status: "pending",
		snapshot,
		bytes,
		...(loginChoice ? { loginChoice: structuredClone(loginChoice) } : {}),
		...(replacement
			? { replacementFingerprint: tokenDanceLoginAccount(replacement.apiKey).sub }
			: {}),
	});
	const returnUrl = new URL(callback);
	returnUrl.searchParams.set("state", flowId);
	const authorize = new URL("/auth", TOKENDANCE_ORIGIN);
	authorize.searchParams.set("app_url", TOKENDANCE_APP_URL);
	authorize.searchParams.set("key_name", "NarraFork");
	authorize.searchParams.set("callback_url", returnUrl.href);
	authorize.searchParams.set(
		"code_challenge",
		createHash("sha256").update(verifier).digest("base64url"),
	);
	authorize.searchParams.set("code_challenge_method", "S256");
	return { authorizeUrl: authorize.href, flowId, expiresAt };
}
function ownedFlow(owner: string, id: string): Flow {
	cleanup();
	const flow = flows.get(id);
	if (!flow || flow.owner !== owner)
		throw fail("Authorization flow expired or unavailable; start again", 404);
	return flow;
}
export function restoreTokenDanceDraft(owner: string, id: string): TokenDanceDraftRestore {
	const flow = ownedFlow(owner, id);
	const draftSnapshot = flow.snapshot;
	flow.snapshot = undefined;
	flow.bytes = 0;
	return { status: flow.status, ...(draftSnapshot ? { draftSnapshot } : {}) };
}
export function cancelTokenDanceOAuth(owner: string, id: string): void {
	const flow = ownedFlow(owner, id);
	flow.verifier = undefined;
	flow.controller?.abort();
	flow.status = "cancelled";
}
export async function completeTokenDanceOAuth(
	owner: string,
	id: string,
	code: string,
): Promise<TokenDanceOAuthComplete> {
	const flow = ownedFlow(owner, id);
	if (!flow.verifier || flow.status !== "pending")
		throw fail("Authorization flow was already consumed", 409);
	const verifier = flow.verifier;
	flow.verifier = undefined; // Claim synchronously before the first await; never replay an exchange.
	const controller = new AbortController();
	flow.controller = controller;
	try {
		const response = await boundedJson(
			`${TOKENDANCE_ORIGIN}/portal/api/v1/auth/keys`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json", "X-App-URL": TOKENDANCE_APP_URL },
				body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }),
			},
			64 * 1024,
			controller,
		);
		const body = record(response.body);
		const key = body?.key;
		if (
			!response.ok ||
			typeof key !== "string" ||
			key.length < 8 ||
			key.length > 4096 ||
			!/^[!-~]+$/.test(key)
		) {
			throw fail("TokenDance authorization failed; start again", 502, response.action);
		}
		await settingsUpdateLock.acquire("settings", async () => {
			if (
				controller.signal.aborted ||
				flow.expiresAt <= Date.now() ||
				flow.status !== "pending" ||
				flow.generation !== generation()
			) {
				throw fail("TokenDance connection changed during authorization", 409);
			}
			assertNoPrefixConflict();
			const latest = structuredClone(settings);
			const store = getProviderKeyStore();
			// Claim an existing returned key before rotating the login slot, so one secret
			// never gains two credential/quota identities. Otherwise replace the old login
			// in place, keeping independent manual credentials and their network/order intact.
			const keys = store.list(TOKENDANCE_KEY_OWNER);
			const replacementId =
				flow.loginChoice?.mode === "replace" ? flow.loginChoice.credentialId : undefined;
			const replacement = keys.find((entry) => entry.id === replacementId);
			if (
				flow.loginChoice?.mode === "replace" &&
				(!replacement ||
					tokenDanceLoginAccount(replacement.apiKey).sub !== flow.replacementFingerprint)
			) {
				throw fail("The selected TokenDance key changed during authorization", 409);
			}
			const login =
				keys.find((entry) => entry.apiKey === key) ??
				replacement ??
				keys.find(isTokenDanceLoginKey) ??
				store.add(TOKENDANCE_KEY_OWNER, { apiKey: key });
			const secretChanged = login.apiKey !== key;
			store.update(login.id, {
				apiKey: key,
				account: tokenDanceLoginAccount(key),
				disabled: false,
			});
			clearKeyCooldown(login.id);
			if (secretChanged) {
				quotaStore.remove(login.id);
				quotaStore.remove(login.id, STREAM_QUOTA_SOURCE);
			}
			for (const previous of keys) {
				if (
					previous.id !== login.id &&
					(isTokenDanceLoginKey(previous) || previous.id === replacement?.id)
				) {
					store.update(previous.id, { account: null, disabled: true });
					clearKeyCooldown(previous.id);
					quotaStore.remove(previous.id);
					quotaStore.remove(previous.id, STREAM_QUOTA_SOURCE);
				}
			}
			latest.tokendance = {
				toolResultImages: latest.tokendance?.toolResultImages,
				modelCollectionInitialized: latest.tokendance?.modelCollectionInitialized,
				apiKey: store.firstKey(TOKENDANCE_KEY_OWNER) ?? key,
				disabled: false,
				generation: generation() + 1,
				models: [],
			};
			saveSettings(latest);
			models = [];
			recoveryAction = undefined;
			flow.status = "completed";
			invalidateRequests();
		});
	} catch (error) {
		if (flow.status === "pending") flow.status = "failed";
		throw error instanceof AppError
			? error
			: fail("TokenDance authorization failed; start again", 502);
	} finally {
		flow.controller = undefined;
	}
	try {
		await refreshTokenDanceModels();
		return { connected: true, modelsRefreshed: true };
	} catch {
		return {
			connected: true,
			modelsRefreshed: false,
			refreshError: "TokenDance model refresh failed",
			...(recoveryAction ? { recoveryAction } : {}),
		};
	}
}
export async function refreshTokenDanceModels(
	signal?: AbortSignal,
): Promise<TokenDanceCatalogModel[]> {
	const config = balanceConfig();
	if (!config) throw fail("TokenDance is not connected", 409);
	const controller = new AbortController();
	// Catalog management remains available while the runtime provider is disabled.
	assertGeneration(config.generation);
	requests.add(controller);
	const unregister = () => requests.delete(controller);
	const abort = () => controller.abort();
	if (signal?.aborted) controller.abort();
	signal?.addEventListener("abort", abort, { once: true });
	try {
		const response = await boundedJson(
			`${TOKENDANCE_ORIGIN}/gateway/v1/models`,
			{
				headers: { Authorization: `Bearer ${config.apiKey}`, "X-App-URL": TOKENDANCE_APP_URL },
			},
			8 * 1024 * 1024,
			controller,
		);
		assertGeneration(config.generation);
		if (controller.signal.aborted) throw fail("TokenDance request cancelled", 409);
		const body = record(response.body);
		if (!response.ok) {
			setTokenDanceRecoveryAction(response.action, config.generation, config.apiKey);
			throw fail("TokenDance model refresh failed", 502, response.action);
		}
		const entries = body?.data;
		if (!Array.isArray(entries)) throw fail("Invalid TokenDance model catalog", 502);
		const next = normalizeCatalog(entries);
		await settingsUpdateLock.acquire("settings", async () => {
			assertGeneration(config.generation);
			if (controller.signal.aborted) throw fail("TokenDance request cancelled", 409);
			const latest = structuredClone(settings);
			if (!latest.tokendance) throw fail("TokenDance is not connected", 409);
			latest.tokendance = { ...latest.tokendance, models: next };
			saveSettings(latest);
		});
		models = next;
		modelsGeneration = config.generation;
		setTokenDanceRecoveryAction(undefined, config.generation, config.apiKey);
		return structuredClone(next);
	} finally {
		unregister();
		signal?.removeEventListener("abort", abort);
	}
}
function invalidateRequests(): void {
	invalidateBilling();
	for (const controller of requests) controller.abort();
	requests.clear();
	for (const flow of flows.values()) {
		flow.controller?.abort();
		flow.verifier = undefined;
		if (flow.status === "pending") flow.status = "cancelled";
	}
}
export async function setTokenDanceDisabled(
	disabled: boolean,
	toolResultImages?: ToolResultImagesMode,
): Promise<TokenDancePublicConnection> {
	return settingsUpdateLock.acquire("settings", async () => {
		if (!settings.tokendance?.apiKey) throw fail("TokenDance is not connected", 409);
		const disabledChanged = disabled !== settings.tokendance.disabled;
		const cached = getTokenDanceCatalogModels();
		const latest = structuredClone(settings);
		latest.tokendance = {
			...settings.tokendance,
			disabled,
			toolResultImages: toolResultImages ?? settings.tokendance.toolResultImages,
			generation: generation() + (disabledChanged ? 1 : 0),
		};
		models = cached;
		saveSettings(latest);
		if (disabledChanged) invalidateRequests();
		modelsGeneration = generation();
		return getTokenDanceConnection();
	});
}
function invalidateBilling(): void {
	balanceCaches.clear();
	for (const entry of payments.values()) {
		if (entry.session?.status === "pending") entry.session.status = "closed";
	}
}
/** Restore one portable login claim without letting an added backup replace the local portal account. */
export function restoreTokenDanceLoginAccount(
	credentialId: string,
	account: Credential["account"] | null,
	replace = false,
): void {
	const store = getProviderKeyStore();
	const keys = store.list(TOKENDANCE_KEY_OWNER);
	const key = keys.find((entry) => entry.id === credentialId);
	if (!key) return;
	const before = keys.filter(isTokenDanceLoginKey);
	// Older packages omitted account metadata. Absence cannot revoke provenance already
	// established locally for this exact secret, even when other metadata is replaced.
	if (!account && isTokenDanceLoginKey(key)) return;
	const claimed = tokenDanceLoginAccount(key.apiKey);
	const valid =
		!!account && account.accountId === "tokendance-login" && account.sub === claimed.sub;
	const bind = valid && (replace || !before.some((entry) => entry.id !== key.id));
	store.update(key.id, { account: bind ? claimed : null });
	if (bind && replace) {
		for (const previous of before) {
			if (previous.id === key.id) continue;
			store.update(previous.id, { account: null, disabled: true });
			clearKeyCooldown(previous.id);
			quotaStore.remove(previous.id);
			quotaStore.remove(previous.id, STREAM_QUOTA_SOURCE);
		}
	}
	const after = store.list(TOKENDANCE_KEY_OWNER).filter(isTokenDanceLoginKey);
	if (
		JSON.stringify(before.map((entry) => [entry.id, entry.apiKey])) !==
		JSON.stringify(after.map((entry) => [entry.id, entry.apiKey]))
	) {
		const next = structuredClone(settings);
		if (next.tokendance) {
			next.tokendance.generation = generation() + 1;
			saveSettings(next);
		}
		recoveryAction = undefined;
		invalidateRequests();
	}
}

function loginConfig(
	logins = getProviderKeyStore().list(TOKENDANCE_KEY_OWNER).filter(isTokenDanceLoginKey),
) {
	const config = getTokenDanceRuntimeConfig();
	if (!config) return undefined;
	// Check uniqueness before enablement: disabling one login cannot select another account.
	const login = logins.length === 1 ? logins[0] : undefined;
	if (!login) return undefined;
	return withProviderKey({ ...config, disabled: config.disabled || !!login.disabled }, login);
}
function balanceConfig() {
	return loginConfig() ?? getTokenDanceRuntimeConfig();
}
function billingConfig() {
	const config = loginConfig();
	if (!config || config.disabled)
		throw fail(
			"TokenDance login is unavailable; sign in again before portal operations",
			409,
			"reauthorize_api_key",
		);
	assertTokenDanceConnection(config.generation, config.apiKey);
	return config;
}
async function billingRequest(
	path: string,
	config: NonNullable<ReturnType<typeof getTokenDanceRuntimeConfig>>,
	body?: unknown,
	signal?: AbortSignal,
) {
	const controller = new AbortController();
	const abort = () => controller.abort();
	signal?.addEventListener("abort", abort, { once: true });
	if (signal?.aborted) controller.abort();
	const unregister = registerTokenDanceRequest(controller, config.generation, config.apiKey);
	const startedAt = performance.now();
	const operation =
		path === "/portal/api/v1/user/balance"
			? "balance"
			: body === undefined
				? "payment_status"
				: "payment_create";
	try {
		const response = await boundedJson(
			`${TOKENDANCE_ORIGIN}${path}`,
			{
				method: body === undefined ? "GET" : "POST",
				headers: {
					Authorization: `Bearer ${config.apiKey}`,
					"X-App-URL": TOKENDANCE_APP_URL,
					"Content-Type": "application/json",
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			},
			64 * 1024,
			controller,
		);
		assertTokenDanceConnection(config.generation, config.apiKey);
		if (controller.signal.aborted) throw fail("TokenDance request cancelled", 409);
		if (!response.ok) {
			setTokenDanceRecoveryAction(response.action, config.generation, config.apiKey);
			throw fail("TokenDance billing request failed", 502, response.action);
		}
		return response.body;
	} finally {
		signal?.removeEventListener("abort", abort);
		unregister();
		const elapsedMs = Math.round(performance.now() - startedAt);
		if (elapsedMs >= 2000)
			console.warn("[TokenDance] Slow billing operation", {
				operation,
				elapsedMs,
				generation: config.generation,
			});
	}
}
function currentBalanceCache(subject: TokenDanceSubject): BalanceCache {
	const identity = tokenDanceQuotaIdentity(subject.config);
	let cache = balanceCaches.get(subject.id);
	if (!cache || cache.generation !== generation() || cache.identity !== identity) {
		cache = { generation: generation(), identity, attemptedAt: -Infinity };
		balanceCaches.set(subject.id, cache);
	}
	importLegacyBalance();
	return cache;
}

export function getTokenDanceQuotaSnapshot(
	credentialId?: string,
): { credentialId: string; snapshot: QuotaSnapshot | undefined } | undefined {
	const subject = balanceSubject(credentialId);
	if (!subject) return undefined;
	importLegacyBalance();
	return {
		credentialId: subject.id,
		snapshot: quotaStore.get(subject.id, tokenDanceQuotaIdentity(subject.config), restoreSnapshot),
	};
}

export function isTokenDanceQuotaRefreshing(credentialId?: string): boolean {
	const subject = balanceSubject(credentialId);
	const cache = subject ? balanceCaches.get(subject.id) : undefined;
	return !!(cache?.task && subject && cache.identity === tokenDanceQuotaIdentity(subject.config));
}

function balanceSummary(cache?: BalanceCache, subject = balanceSubject()): TokenDanceBalance {
	const snapshot = subject
		? quotaStore.get(subject.id, tokenDanceQuotaIdentity(subject.config), restoreSnapshot)
		: undefined;
	const { recoveryAction: _storedAction, ...stored } = (snapshot?.detail ??
		{}) as Partial<TokenDanceBalance>;
	return {
		generation: cache?.generation ?? generation(),
		credits: stored.credits ?? null,
		creditsUsed: stored.creditsUsed ?? null,
		balance: stored.balance ?? null,
		updatedAt: stored.updatedAt ?? null,
		loading: !!cache?.task,
		hasError: stored.hasError ?? false,
		...(recoveryAction && subject?.config.apiKey === loginConfig()?.apiKey
			? { recoveryAction }
			: {}),
	};
}

/** Stale-while-revalidate: never waits on the upstream in ordinary user requests. */
export function getTokenDanceBalance(): TokenDanceBalance {
	const subject = balanceSubject();
	if (!subject) return balanceSummary();
	const cache = currentBalanceCache(subject);
	if (!subject.config.disabled && Date.now() - cache.attemptedAt >= BALANCE_TTL) {
		void refreshTokenDanceBalance(false).catch(() => {});
	}
	return balanceSummary(cache, subject);
}
function parseBalance(body: unknown, config: TokenDanceSettings): TokenDanceBalance {
	const value = record(record(body)?.balance);
	if (
		!value ||
		![value.credits, value.credits_used, value.balance].every(Number.isSafeInteger) ||
		(value.credits as number) < 0 ||
		(value.credits_used as number) < 0 ||
		(value.credits as number) - (value.credits_used as number) !== value.balance
	)
		throw fail("Invalid TokenDance balance", 502);
	return {
		generation: config.generation,
		credits: value.credits as number,
		creditsUsed: value.credits_used as number,
		balance: value.balance as number,
		updatedAt: Date.now(),
		loading: false,
		hasError: false,
		...(recoveryAction && config.apiKey === loginConfig()?.apiKey ? { recoveryAction } : {}),
	};
}

/** Fetch one balance without applying the legacy wrapper's error-state handling. */
export async function probeTokenDanceQuota(
	credential: TokenDanceSubject,
	signal: AbortSignal,
): Promise<QuotaSnapshot> {
	const value = parseBalance(
		await billingRequest("/portal/api/v1/user/balance", credential.config, undefined, signal),
		credential.config,
	);
	return tokenDanceSnapshot(value, value.updatedAt ?? Date.now());
}

export async function refreshTokenDanceBalance(
	force = true,
	credentialId?: string,
): Promise<TokenDanceBalance> {
	const subject = balanceSubject(credentialId);
	if (!subject || subject.config.disabled)
		throw fail("TokenDance login or selected credential is unavailable", 409);
	assertTokenDanceConnection(subject.config.generation, subject.config.apiKey);
	const cache = currentBalanceCache(subject);
	if (cache.task) return cache.task;
	if (!force && Date.now() - cache.attemptedAt < BALANCE_TTL) return balanceSummary(cache, subject);
	cache.attemptedAt = Date.now();
	const identity = tokenDanceQuotaIdentity(subject.config);
	const current = () => {
		const live = balanceSubject(credentialId);
		return (
			balanceCaches.get(subject.id) === cache &&
			live?.id === subject.id &&
			tokenDanceQuotaIdentity(live.config) === identity &&
			!live.config.disabled
		);
	};
	let task: Promise<TokenDanceBalance> | undefined;
	task = (async () => {
		try {
			const snapshot = await probeTokenDanceQuota(subject, new AbortController().signal);
			if (!current()) {
				throw fail("TokenDance connection changed", 409);
			}
			quotaStore.set(subject.id, identity, snapshot);
		} catch (error) {
			if (current()) {
				const previous = balanceSummary({ ...cache, task: undefined }, subject);
				quotaStore.set(
					subject.id,
					identity,
					tokenDanceSnapshot(
						{ ...previous, loading: false, hasError: true },
						Date.now(),
						"TokenDance balance request failed",
					),
					false,
				);
			}
			throw error;
		} finally {
			if (balanceCaches.get(subject.id) === cache && cache.task === task) cache.task = undefined;
		}
		return current()
			? balanceSummary(cache, subject)
			: {
					generation: generation(),
					credits: null,
					creditsUsed: null,
					balance: null,
					updatedAt: null,
					loading: false,
					hasError: true,
				};
	})();
	cache.task = task;
	return task;
}
function safePaymentString(value: unknown, key: string): value is string {
	if (typeof value !== "string" || value.length > 4096 || value.includes(key)) return false;
	try {
		return !decodeURIComponent(value).includes(key);
	} catch {
		return false;
	}
}
function paymentPath(id: string): string {
	return `/portal/api/v1/payment/sessions/${id}`;
}
function parsePayment(value: unknown, entry: PaymentEntry, key: string): TokenDancePaymentSession {
	const raw = record(record(value)?.session);
	if (
		!raw ||
		!safePaymentString(raw.id, key) ||
		!/^[A-Za-z0-9_-]{1,128}$/.test(raw.id) ||
		raw.amount !== entry.amount ||
		!["pending", "paid", "failed", "closed", "refunded", "expired"].includes(String(raw.status))
	)
		throw fail("Invalid TokenDance payment session", 502);
	if (entry.session && raw.id !== entry.session.id)
		throw fail("Invalid TokenDance payment session", 502);
	const time = (value: unknown): number => {
		if (
			!Number.isSafeInteger(value) ||
			(value as number) < 1_577_836_800 ||
			(value as number) > 4_102_444_800
		)
			throw fail("Invalid TokenDance payment timestamp", 502);
		return (value as number) * 1000;
	};
	const createdAt = time(raw.created_at),
		expiresAt = time(raw.expired_at);
	if (
		createdAt > Date.now() + 60_000 ||
		expiresAt <= createdAt ||
		expiresAt - createdAt > PAYMENT_TTL ||
		expiresAt > Date.now() + PAYMENT_TTL + 60_000
	)
		throw fail("Invalid TokenDance payment expiry", 502);
	if (
		!safePaymentString(raw.status_url, key) ||
		raw.status_url !== `${TOKENDANCE_ORIGIN}${paymentPath(raw.id)}`
	)
		throw fail("Invalid TokenDance payment status URL", 502);
	if (!safePaymentString(raw.payment_url, key)) throw fail("Invalid TokenDance payment URL", 502);
	let payment: URL;
	try {
		payment = new URL(raw.payment_url);
	} catch {
		throw fail("Invalid TokenDance payment URL", 502);
	}
	if (payment.protocol !== "https:" || payment.username || payment.password)
		throw fail("Invalid TokenDance payment URL", 502);
	let alipayUrl: string | undefined;
	if (raw.alipay_url !== undefined) {
		if (!safePaymentString(raw.alipay_url, key)) throw fail("Invalid TokenDance Alipay URL", 502);
		let alipay: URL;
		try {
			alipay = new URL(raw.alipay_url);
		} catch {
			throw fail("Invalid TokenDance Alipay URL", 502);
		}
		if (
			alipay.protocol !== "alipays:" ||
			alipay.hostname !== "platformapi" ||
			alipay.pathname !== "/startapp" ||
			alipay.username ||
			alipay.password ||
			alipay.hash ||
			alipay.port
		)
			throw fail("Invalid TokenDance Alipay URL", 502);
		alipayUrl = raw.alipay_url;
	}
	const paidAt = raw.paid_at === undefined || raw.paid_at === null ? undefined : time(raw.paid_at);
	if (paidAt !== undefined && (paidAt < createdAt || paidAt > Date.now() + 60_000))
		throw fail("Invalid TokenDance paid timestamp", 502);
	return {
		id: raw.id,
		generation: entry.generation,
		amount: entry.amount,
		status: raw.status as TokenDancePaymentSession["status"],
		paymentUrl: raw.payment_url,
		...(alipayUrl ? { alipayUrl } : {}),
		createdAt,
		expiresAt,
		...(paidAt === undefined ? {} : { paidAt }),
	};
}
function paymentUnconfirmed(): AppError {
	return new AppError(
		"TokenDance payment expired without confirmation; check the platform if paid",
		502,
		"TOKENDANCE_PAYMENT_EXPIRED_UNCONFIRMED",
	);
}
function refreshBalanceAfterPayment(expected: number): void {
	assertTokenDanceConnection(expected);
	if (recoveryAction === "top_up_balance") recoveryAction = undefined;
	// Start immediately under the confirmed generation; existing request/cache identity
	// guards discard late results after another payment or a connection change.
	const subject = balanceSubject();
	if (subject) balanceCaches.delete(subject.id);
	void refreshTokenDanceBalance().catch(() => {});
}
async function pollPayment(entry: PaymentEntry): Promise<void> {
	if (entry.poll) return entry.poll;
	const session = entry.session;
	if (session?.status !== "pending" || entry.generation !== generation()) return;
	const finalCheck = Date.now() >= session.expiresAt;
	if (entry.finalChecked) {
		if (entry.finalError) throw paymentUnconfirmed();
		return;
	}
	if (!finalCheck && Date.now() - entry.polledAt < 3000) return;
	// Claim synchronously: concurrent and later GETs cannot replay the final query.
	if (finalCheck) entry.finalChecked = true;
	entry.polledAt = Date.now();
	const task = (async () => {
		try {
			const config = entry.config;
			assertTokenDanceConnection(config.generation, config.apiKey);
			const next = parsePayment(
				await billingRequest(paymentPath(session.id), config),
				entry,
				config.apiKey,
			);
			assertTokenDanceConnection(entry.generation);
			if (finalCheck && next.status === "pending") next.status = "expired";
			entry.session = next;
			if (next.status === "paid") refreshBalanceAfterPayment(entry.generation);
		} catch (error) {
			if (finalCheck) {
				entry.finalError = true;
				throw paymentUnconfirmed();
			}
			throw error;
		} finally {
			entry.poll = undefined;
		}
	})();
	entry.poll = task;
	return task;
}
export async function createTokenDancePaymentSession(
	owner: string,
	input: TokenDancePaymentCreate,
): Promise<TokenDancePaymentSession> {
	if (
		!Number.isInteger(input.amount) ||
		input.amount < 1 ||
		input.amount > 100000 ||
		!Number.isSafeInteger(input.generation) ||
		!/^[A-Za-z0-9_-]{16,128}$/.test(input.requestId)
	)
		throw fail("Invalid TokenDance payment request");
	if (input.billingInstance !== billingInstance)
		throw fail("TokenDance billing instance changed; reopen payment dialog", 409);
	const config = billingConfig();
	assertTokenDanceConnection(input.generation);
	cleanup();
	const requestKey = JSON.stringify([owner, input.generation, input.requestId]);
	const prior = payments.get(requestKey);
	if (prior) {
		if (prior.amount !== input.amount) throw fail("TokenDance payment request conflicts", 409);
		const priorSession = prior.session ?? (await prior.task);
		if (!priorSession) throw fail("TokenDance payment request unavailable", 409);
		return structuredClone(priorSession);
	}
	if (
		payments.size >= 100 ||
		[...payments.values()].filter((entry) => entry.owner === owner).length >= 10
	)
		throw fail("Too many TokenDance payment requests", 429);
	const entry: PaymentEntry = {
		owner,
		config: { ...config },
		generation: input.generation,
		amount: input.amount,
		retireAt: Date.now() + PAYMENT_TTL,
		polledAt: Date.now(),
	};
	payments.set(requestKey, entry);
	entry.task = (async () => {
		const value = await billingRequest("/portal/api/v1/payment/sessions", config, {
			amount: input.amount,
		});
		const session = parsePayment(value, entry, config.apiKey);
		assertTokenDanceConnection(entry.generation);
		entry.session = session;
		// Only confirmed creates gain expiry-based retention. Uncertain creates retain
		// their original bounded deduplication TTL and still consume the request budget.
		entry.retireAt = Math.max(entry.retireAt, session.expiresAt + PAYMENT_FINAL_QUERY_GRACE);
		if (session.status === "paid") refreshBalanceAfterPayment(entry.generation);
		return session;
	})();
	return structuredClone(await entry.task);
}
export async function getTokenDancePaymentSession(
	owner: string,
	id: string,
): Promise<TokenDancePaymentSession> {
	cleanup();
	const entry = [...payments.values()].find(
		(entry) =>
			entry.owner === owner && entry.session?.id === id && entry.generation === generation(),
	);
	if (!entry) throw fail("TokenDance payment session not found", 404);
	assertTokenDanceConnection(entry.generation);
	await pollPayment(entry).catch((error) => {
		if (entry.finalError) throw error;
	});
	// A joined pre-deadline request is not the one final post-deadline check.
	if (entry.session?.status === "pending" && Date.now() >= entry.session.expiresAt) {
		await pollPayment(entry);
	}
	if (!entry.session) throw fail("TokenDance payment session not found", 404);
	return structuredClone(entry.session);
}

export async function deleteTokenDanceConnection(): Promise<void> {
	await settingsUpdateLock.acquire("settings", async () => {
		const store = getProviderKeyStore();
		const credentialIds = store.list(TOKENDANCE_KEY_OWNER).map((key) => key.id);
		credentialIds.push(TOKENDANCE_PREFIX);
		const latest = structuredClone(settings);
		latest.tokendance = { apiKey: "", disabled: false, generation: generation() + 1 };
		// Only model-reference fields belong to this connection. Prompts, permission
		// patterns and retry keywords may legitimately start with the same text.
		// Disconnected installations may also have an unrelated legacy manual prefix.
		if (settings.tokendance?.apiKey) {
			const agent = latest.agent;
			const isReference = (value: unknown) =>
				typeof value === "string" && (value === "tokendance" || value.startsWith("tokendance:"));
			for (const field of [
				"defaultModel",
				"summaryModel",
				"translationModel",
				"promptOptimizeModel",
			] as const) {
				if (isReference(agent[field])) agent[field] = "";
			}
			for (const field of ["hiddenModels", "disabledProviders", "providerOrder"] as const) {
				const values = agent[field];
				if (values) agent[field] = values.filter((value) => !isReference(value));
			}
			if (agent.customModels)
				agent.customModels = agent.customModels.filter((model) => !isReference(model.value));
			if (agent.modelCards)
				agent.modelCards = agent.modelCards.filter((card) => !isReference(card.modelKey));
			rewriteConnectionOverrides((model) => (isReference(model) ? null : model));
			if (agent.subagentModels) {
				for (const key of Object.keys(
					agent.subagentModels,
				) as (keyof typeof agent.subagentModels)[]) {
					if (isReference(agent.subagentModels[key])) agent.subagentModels[key] = "";
				}
			}
			for (const pool of Object.values(agent.subagentModelReasoningEfforts ?? {})) {
				for (const model of Object.keys(pool)) {
					if (isReference(model)) delete pool[model];
				}
			}
			if (agent.subagentAllowedModels) {
				for (const key of Object.keys(
					agent.subagentAllowedModels,
				) as (keyof typeof agent.subagentAllowedModels)[]) {
					const values = agent.subagentAllowedModels[key];
					if (values)
						agent.subagentAllowedModels[key] = values.filter((value) => !isReference(value));
				}
			}
		}
		saveSettings(latest);
		invalidateRequests();
		models = [];
		modelsGeneration = -1;
		recoveryAction = undefined;
		store.removeProvider(TOKENDANCE_KEY_OWNER);
		for (const credentialId of credentialIds) quotaStore.remove(credentialId);
	});
}
