import type { ToolResultImagesMode } from "./tool-result-images";

/** TokenDance's fixed identity is attribution, not this installation's callback origin. */
export const TOKENDANCE_APP_URL = "https://tokendanceconnect.narrafork.dev/";
export const TOKENDANCE_ORIGIN = "https://tokendance.space";
export const TOKENDANCE_PREFIX = "tokendance";

export type TokenDanceRecoveryAction = "top_up_balance" | "reauthorize_api_key" | "api_key_quota";

export function parseTokenDanceRecoveryAction(
	value: unknown,
): TokenDanceRecoveryAction | undefined {
	return value === "top_up_balance" || value === "reauthorize_api_key" || value === "api_key_quota"
		? value
		: undefined;
}

export type TokenDanceProtocol =
	"openai-responses" | "anthropic-messages" | "completions-compatible" | "gemini-compatible";

export interface TokenDanceCatalogModel {
	id: string;
	name: string;
	context_length: number;
	supported_protocols: string[];
}

/** Catalog protocol ids in preference order, with the request protocol each selects. */
const TOKENDANCE_CATALOG_PROTOCOLS: readonly (readonly [string, TokenDanceProtocol])[] = [
	["anthropic:messages", "anthropic-messages"],
	["openai:responses", "openai-responses"],
	["openai:chat-completions", "completions-compatible"],
	["gemini:generate-content", "gemini-compatible"],
];

/** Every request protocol a catalog entry supports, in preference order. */
export function tokenDanceProtocols(protocols: readonly string[]): TokenDanceProtocol[] {
	return TOKENDANCE_CATALOG_PROTOCOLS.flatMap(([id, protocol]) =>
		protocols.includes(id) ? [protocol] : [],
	);
}

export function selectTokenDanceProtocol(
	protocols: readonly string[],
): TokenDanceProtocol | undefined {
	return tokenDanceProtocols(protocols)[0];
}

/** Never include an API Key in this public connection DTO. */
export interface TokenDancePublicConnection {
	toolResultImages?: ToolResultImagesMode;
	connected: boolean;
	name: string;
	disabled: boolean;
	generation: number;
	/** Process identity for billing retries; not an account credential. */
	billingInstance?: string;
	/** Local checkout prerequisite, independent of whether inference keys are connected. */
	billingLoginAvailable?: boolean;
	models: TokenDanceCatalogModel[];
	recoveryAction?: TokenDanceRecoveryAction;
	/** No trusted login provenance: an administrator must choose before authorizing. */
	unboundKeys?: Array<{ id: string; label: string }>;
}

export type TokenDanceLoginChoice = { mode: "replace"; credentialId: string } | { mode: "add" };

/** User-authored unsaved fields only; TokenDance credentials must be excluded. */
export interface TokenDanceDraftSnapshot {
	draft: Record<string, unknown>;
	baseline: Record<string, unknown>;
	addPage?: Record<string, unknown>;
}

export interface TokenDanceOAuthStart {
	authorizeUrl: string;
	flowId: string;
	expiresAt: number;
}

export interface TokenDanceOAuthComplete {
	connected: true;
	modelsRefreshed: boolean;
	refreshError?: string;
	recoveryAction?: TokenDanceRecoveryAction;
}

export interface TokenDanceDraftRestore {
	draftSnapshot?: TokenDanceDraftSnapshot;
	status: "pending" | "completed" | "failed" | "cancelled";
}

/** Monetary values stay integer micro-CNY (1 CNY = 1,000,000 units). */
export interface TokenDanceBalance {
	generation: number;
	credits: number | null;
	creditsUsed: number | null;
	balance: number | null;
	updatedAt: number | null;
	loading: boolean;
	hasError: boolean;
	recoveryAction?: TokenDanceRecoveryAction;
}

export type TokenDancePaymentStatus =
	"pending" | "paid" | "failed" | "closed" | "refunded" | "expired";

/** Sanitized payment data only; upstream status URL and API Key are server-only. */
export interface TokenDancePaymentSession {
	id: string;
	generation: number;
	amount: number;
	status: TokenDancePaymentStatus;
	paymentUrl: string;
	alipayUrl?: string;
	createdAt: number;
	expiresAt: number;
	paidAt?: number;
}

export interface TokenDancePaymentCreate {
	amount: number;
	generation: number;
	/** Reject retries made against another server process after receipt state was lost. */
	billingInstance: string;
	/** Stable across retries of one user-confirmed order, never an API credential. */
	requestId: string;
}
