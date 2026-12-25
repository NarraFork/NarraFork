import { apiUrl } from "@frontend/lib/base-path";
import type { Locale } from "@shared/i18n-locales";
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { writeCurrentUserCache } from "../current-user-cache";
import {
	apiBase,
	ApiError,
	authorizedFetch,
	confirmAuthUser,
	getAuthSnapshot,
	readFetchError,
	request,
	type RequestOptions,
} from "./client";
import type { ApiEntity } from "./types";

/** Session result returned on a successful (single-factor or post-MFA) login. */
export interface LoginSession {
	user: ApiEntity;
	token: string;
	language: Locale;
}

/** Returned by /auth/login when the account has a second factor enrolled. */
export interface MfaChallenge {
	mfaRequired: true;
	mfaToken: string;
	methods: Array<"totp" | "backup_code" | "passkey">;
}

export type LoginResult = LoginSession | MfaChallenge;
export const CURRENT_USER_TIMEOUT_MS = 10_000;

export type StepUpMethod = "totp" | "backup_code" | "passkey";
/** Mirrors STEP_UP_PURPOSES in server/services/step-up-service.ts. */
export type StepUpPurpose = "credentials.export" | "storage.export.providers";

export function isMfaChallenge(r: LoginResult): r is MfaChallenge {
	return "mfaRequired" in r && r.mfaRequired === true;
}

/** PinInput preserves an empty middle cell as a space, even in numeric mode. */
export function isCompleteTotp(code: string): boolean {
	return /^\d{6}$/.test(code);
}

/** Current MFA status for the security settings page. */
export interface MfaStatus {
	/** Whether a second factor is REQUIRED at login (the explicit opt-in switch). */
	mfaEnabled: boolean;
	totpEnabled: boolean;
	backupCodesRemaining: number;
	passkeyCount: number;
	/** The account was created by an SSO or LDAP login and has no password of its own. */
	passwordManaged?: boolean;
}

export interface TotpSetupResult {
	secret: string;
	uri: string;
	qrDataUrl: string;
}

export interface PasskeySummary {
	id: string;
	name: string | null;
	deviceType: string | null;
	backedUp: boolean;
	lastUsedAt: string | null;
	createdAt: string;
}

/** One of a user's git commit identities. Several may exist, exactly one of them is the default. */
export interface GitIdentity {
	id: string;
	name: string;
	email: string;
	isDefault: boolean;
	createdAt: string;
}

/** A configured SSO provider exposed on the login page. */
export interface SsoProvider {
	id: string;
	name: string;
}

/**
 * A user's linked external identity.
 *
 * A `provider` starting with `ldap:` means this is the account's directory login rather
 * than a federation link: it cannot be unlinked, because doing so would lock the person out.
 */
export interface SsoIdentity {
	id: string;
	provider: string;
	/** The provider's own identifier for this account (the directory login name for LDAP). */
	subject: string;
	email: string | null;
	displayName: string | null;
	lastLoginAt: string | null;
	createdAt: string;
}

/** Admin view of one OIDC provider (clientSecret arrives masked). */
export interface AdminOidcProvider {
	id: string;
	name: string;
	issuer: string;
	clientId: string;
	clientSecret?: string;
	scopes?: string[];
	allowSignup?: boolean;
	allowedEmailDomains?: string[];
	enabled?: boolean;
}

export interface AdminWebauthnConfig {
	rpID?: string;
	rpName?: string;
	origins?: string[];
}

/**
 * The single LDAP / Active Directory directory used as a credential provider.
 *
 * Only a credential source: the local account stays the authorization record, so this
 * block carries connection details and attribute mapping — never a role or a policy
 * about who may sign in (that is the registration switch).
 */
export interface AdminLdapConfig {
	enabled: boolean;
	url: string;
	startTls?: boolean;
	tlsRejectUnauthorized?: boolean;
	connectTimeoutMs?: number;
	timeoutMs?: number;
	mode?: "search" | "direct";
	bindDn?: string;
	/** Arrives masked on read; empty or masked on write keeps the stored value. */
	bindPassword?: string;
	searchBase?: string;
	searchScope?: "sub" | "one" | "base";
	searchFilter?: string;
	bindDnTemplate?: string;
	usernameAttribute?: string;
	emailAttribute?: string;
	displayNameAttribute?: string;
}

/** Where a connection probe stopped; mirrors the server's `LdapProbeStage`. */
export type LdapProbeStage = "config" | "connect" | "service_bind" | "search" | "user_bind" | "ok";

export interface LdapProbeResult {
	stage: LdapProbeStage;
	ok: boolean;
	message: string;
	user?: { dn: string; id: string; email?: string; displayName?: string };
}

export interface AdminAuthConfig {
	oidcProviders: AdminOidcProvider[];
	webauthn: AdminWebauthnConfig | null;
	/** `null` when the instance has no directory configured. */
	ldap?: AdminLdapConfig | null;
	/** IPs or CIDRs of reverse proxies; omitted on write = keep the stored list. */
	trustedProxyCidrs?: string[];
}

/** What the server answers: the config plus what it noticed about this very request. */
export interface AdminAuthConfigView extends AdminAuthConfig {
	/** This request came through a proxy at this address, and the list does not cover it. */
	untrustedProxyPeer?: string | null;
}

/** A single-use registration code as shown in the admin list (never the plaintext). */
export interface RegistrationCode {
	id: string;
	note: string | null;
	role: "admin" | "user";
	boundUsername: string | null;
	expiresAt: string;
	usedAt: string | null;
	revokedAt: string | null;
	createdAt: string;
	createdByUsername: string | null;
	usedByUsername: string | null;
	status: "active" | "used" | "revoked" | "expired";
}

/** Creation response: `code` is the plaintext, shown once and never retrievable again. */
export interface CreatedRegistrationCode extends RegistrationCode {
	code: string;
}

/** True when the browser exposes the WebAuthn API (secure context required). */
export function isPasskeySupported(): boolean {
	return (
		typeof window !== "undefined" &&
		typeof window.PublicKeyCredential !== "undefined" &&
		!!navigator.credentials
	);
}

/**
 * True when a WebAuthn ceremony failed because the user dismissed/aborted the
 * browser prompt (rather than a real error). Callers treat this as a silent
 * no-op instead of surfacing an error. The browser throws a DOMException whose
 * `name` is "NotAllowedError" (cancelled/timed out) or "AbortError" (aborted).
 */
export function isUserCancelledWebAuthn(e: unknown): boolean {
	const name = (e as { name?: string } | null | undefined)?.name;
	return name === "NotAllowedError" || name === "AbortError";
}

export const authApi = {
	authStatus: () => request<{ hasUsers: boolean; registrationOpen: boolean }>("/auth/status"),
	register: (data: {
		username: string;
		password: string;
		language?: string;
		/** Single-use invitation; required when public registration is closed. */
		code?: string;
	}) =>
		request<LoginSession>("/auth/register", {
			method: "POST",
			body: JSON.stringify(data),
		}),
	login: (data: { username: string; password: string }) =>
		request<LoginResult>("/auth/login", {
			method: "POST",
			body: JSON.stringify(data),
		}),
	me: async (options?: RequestOptions) => {
		const { generation, hasToken } = getAuthSnapshot();
		const timeout = AbortSignal.timeout(CURRENT_USER_TIMEOUT_MS);
		const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
		const user = await request<ApiEntity>("/auth/me", { ...options, signal });
		signal.throwIfAborted();
		if (getAuthSnapshot().generation !== generation) {
			throw new DOMException("Session changed", "AbortError");
		}
		if (hasToken) {
			writeCurrentUserCache(user);
			confirmAuthUser(generation, user.id);
		}
		return user;
	},

	// MFA — login second step
	mfaVerify: (data: { mfaToken: string; method: "totp" | "backup_code"; code: string }) =>
		request<LoginSession>("/auth/mfa/verify", {
			method: "POST",
			body: JSON.stringify(data),
		}),

	// MFA — management (settings → security)
	getSecurityStatus: () => request<MfaStatus>("/auth/me/security"),
	/** Change one's own password. Every other session of the account ends. */
	changePassword: (data: { currentPassword: string; newPassword: string }) =>
		request<{ ok: boolean }>("/auth/me/password", {
			method: "POST",
			body: JSON.stringify(data),
		}),
	/** Toggle the login-time second-factor requirement. */
	setMfaEnabled: (enabled: boolean) =>
		request<{ ok: boolean; mfaEnabled: boolean }>("/auth/me/mfa", {
			method: "PATCH",
			body: JSON.stringify({ enabled }),
		}),
	totpSetup: () => request<TotpSetupResult>("/auth/me/totp/setup", { method: "POST" }),
	totpActivate: (code: string) =>
		request<{ ok: boolean; backupCodes: string[] }>("/auth/me/totp/activate", {
			method: "POST",
			body: JSON.stringify({ code }),
		}),
	totpDisable: (data: { code?: string; password?: string }) =>
		request<{ ok: boolean }>("/auth/me/totp", {
			method: "DELETE",
			body: JSON.stringify(data),
		}),

	// === Passkey: passwordless login ===

	/** Perform a usernameless passkey login, returning a session on success. */
	passkeyLogin: async (): Promise<LoginSession> => {
		const optionsJSON = await request<Parameters<typeof startAuthentication>[0]["optionsJSON"]>(
			"/auth/passkey/login/options",
			{ method: "POST", body: JSON.stringify({}) },
		);
		const response = await startAuthentication({ optionsJSON });
		return request<LoginSession>("/auth/passkey/login/verify", {
			method: "POST",
			body: JSON.stringify({ response }),
		});
	},

	// === Passkey: second factor (after password) ===

	/** Complete the passkey second-factor step using an MFA challenge token. */
	passkeyMfaVerify: async (mfaToken: string): Promise<LoginSession> => {
		const optionsJSON = await request<Parameters<typeof startAuthentication>[0]["optionsJSON"]>(
			"/auth/mfa/passkey/options",
			{ method: "POST", body: JSON.stringify({ mfaToken }) },
		);
		const response = await startAuthentication({ optionsJSON });
		return request<LoginSession>("/auth/mfa/passkey/verify", {
			method: "POST",
			body: JSON.stringify({ mfaToken, response }),
		});
	},

	// === Step-up: password + second factor before a high-risk action ===

	stepUpMethods: () => request<{ methods: StepUpMethod[] }>("/auth/step-up/methods"),

	/** Returns a single-use grant for `purpose`; a passkey prompts the browser first. */
	stepUp: async (input: {
		purpose: StepUpPurpose;
		password: string;
		method: StepUpMethod;
		code?: string;
	}): Promise<{ token: string; expiresAt: number }> => {
		let response: unknown;
		if (input.method === "passkey") {
			const optionsJSON = await request<Parameters<typeof startAuthentication>[0]["optionsJSON"]>(
				"/auth/step-up/passkey/options",
				{ method: "POST", body: JSON.stringify({}) },
			);
			response = await startAuthentication({ optionsJSON });
		}
		return request("/auth/step-up", {
			method: "POST",
			body: JSON.stringify({ ...input, ...(response ? { response } : {}) }),
		});
	},

	// === Passkey: management (settings → security) ===

	listPasskeys: () => request<{ passkeys: PasskeySummary[] }>("/auth/me/passkeys"),

	/** Register a new passkey on the current device. */
	registerPasskey: async (name?: string): Promise<{ ok: boolean }> => {
		const optionsJSON = await request<Parameters<typeof startRegistration>[0]["optionsJSON"]>(
			"/auth/me/passkeys/register/options",
			{ method: "POST", body: JSON.stringify({}) },
		);
		const response = await startRegistration({ optionsJSON });
		return request<{ ok: boolean }>("/auth/me/passkeys/register/verify", {
			method: "POST",
			body: JSON.stringify({ response, name }),
		});
	},

	renamePasskey: (id: string, name: string) =>
		request<{ ok: boolean }>(`/auth/me/passkeys/${id}`, {
			method: "PATCH",
			body: JSON.stringify({ name }),
		}),

	deletePasskey: (id: string) =>
		request<{ ok: boolean }>(`/auth/me/passkeys/${id}`, { method: "DELETE" }),

	// === SSO / OIDC ===

	/** Public: list enabled SSO providers for the login page. */
	listSsoProviders: () => request<{ providers: SsoProvider[] }>("/auth/sso/providers"),

	/** Server-side path users hit to begin an SSO login (browser navigates here). */
	ssoStartUrl: (providerId: string) => apiUrl(`/auth/sso/${encodeURIComponent(providerId)}/start`),

	/** Exchange the one-time SSO code (from the callback redirect) for a session. */
	ssoExchange: (code: string) =>
		request<LoginSession>("/auth/sso/exchange", {
			method: "POST",
			body: JSON.stringify({ code }),
		}),

	/** List the current user's linked SSO identities. */
	listIdentities: () => request<{ identities: SsoIdentity[] }>("/auth/me/identities"),

	/** Begin linking a provider to the current account; returns the authorize URL. */
	ssoLinkStart: (providerId: string) =>
		request<{ authorizeUrl: string }>(`/auth/sso/${encodeURIComponent(providerId)}/link/start`, {
			method: "POST",
		}),

	/** Unlink an SSO identity. */
	unlinkIdentity: (id: string) =>
		request<{ ok: boolean }>(`/auth/me/identities/${id}`, { method: "DELETE" }),

	// === Admin: instance auth configuration (LDAP + OIDC + WebAuthn) ===

	getAuthConfig: () => request<AdminAuthConfigView>("/admin/auth-config"),
	updateAuthConfig: (config: AdminAuthConfig) =>
		request<AdminAuthConfigView>("/admin/auth-config", {
			method: "PATCH",
			body: JSON.stringify(config),
		}),

	/**
	 * Probe the directory configuration, optionally with a test account.
	 *
	 * `config` carries unsaved form values so an admin can find out whether the settings
	 * work before committing them; the server inherits the stored service password when
	 * the submitted one is empty or masked.
	 */
	testLdap: (input: { config?: AdminLdapConfig; username?: string; password?: string }) =>
		request<LdapProbeResult>("/admin/ldap/test", {
			method: "POST",
			body: JSON.stringify(input),
		}),

	// Avatar
	uploadAvatar: async (file: File) => {
		const formData = new FormData();
		formData.append("file", file);
		const res = await authorizedFetch(`${apiBase()}/auth/me/avatar`, {
			method: "PATCH",
			body: formData,
		});
		if (res.status === 401) {
			// readFetchError decides whether the session is actually gone.
			const error = await readFetchError(res, "Unauthorized");
			throw new ApiError(error.message, 401, error.data);
		}
		if (!res.ok) {
			const error = await readFetchError(res, "Upload failed");
			throw new ApiError(error.message, res.status, error.data);
		}
		return res.json() as Promise<{ ok: boolean; avatarImageId: string }>;
	},
	deleteAvatar: () => request<{ ok: boolean }>("/auth/me/avatar", { method: "DELETE" }),
	updateProfile: (data: { gitUsername?: string; gitEmail?: string }) =>
		request<{ ok: boolean }>("/auth/me", { method: "PATCH", body: JSON.stringify(data) }),

	// === Git commit identities ===
	// A user keeps several; each narrator turn commits under the acting user's pick
	// for that narrator, else their default identity, else the host git config.

	listGitIdentities: () => request<GitIdentity[]>("/auth/git-identities"),

	createGitIdentity: (data: { name: string; email: string }) =>
		request<GitIdentity>("/auth/git-identities", {
			method: "POST",
			body: JSON.stringify(data),
		}),

	/** Promote an identity to default (`isDefault` is promote-only; demotion is refused). */
	updateGitIdentity: (id: string, data: { name?: string; email?: string; isDefault?: true }) =>
		request<GitIdentity>(`/auth/git-identities/${id}`, {
			method: "PATCH",
			body: JSON.stringify(data),
		}),

	deleteGitIdentity: (id: string) =>
		request<{ ok: boolean }>(`/auth/git-identities/${id}`, { method: "DELETE" }),

	// Admin
	listUsers: () => request<ApiEntity[]>("/admin/users"),
	deleteUser: (id: string) => request<ApiEntity>(`/admin/users/${id}`, { method: "DELETE" }),
	updateUser: (
		id: string,
		data: { username?: string; password?: string; role?: "admin" | "user" },
	) => request<ApiEntity>(`/admin/users/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
	/** End every session of one user. */
	revokeUserSessions: (id: string) =>
		request<{ ok: boolean }>(`/admin/users/${id}/revoke-sessions`, { method: "POST" }),
	createUser: (data: {
		username: string;
		password: string;
		role?: "admin" | "user";
		language?: string;
	}) => request<ApiEntity>("/admin/users", { method: "POST", body: JSON.stringify(data) }),
	updateAdminSettings: (data: { registrationOpen: boolean }) =>
		request<ApiEntity>("/admin/settings", { method: "PATCH", body: JSON.stringify(data) }),

	// Registration codes
	listRegistrationCodes: () => request<{ codes: RegistrationCode[] }>("/admin/registration-codes"),
	createRegistrationCode: (data: {
		note?: string;
		role?: "admin" | "user";
		username?: string;
		expiresInHours?: number;
	}) =>
		request<CreatedRegistrationCode>("/admin/registration-codes", {
			method: "POST",
			body: JSON.stringify(data),
		}),
	revokeRegistrationCode: (id: string) =>
		request<RegistrationCode>(`/admin/registration-codes/${id}/revoke`, { method: "POST" }),
	deleteRegistrationCode: (id: string) =>
		request<{ ok: boolean }>(`/admin/registration-codes/${id}`, { method: "DELETE" }),
	listAdminTerminals: () =>
		request<{
			terminals: ApiEntity[];
			orphanSockets: { socketPath: string; terminalId: string }[];
		}>("/admin/terminals"),
	killAdminTerminal: (id: string) =>
		request<ApiEntity>(`/admin/terminals/${id}`, { method: "DELETE" }),
	batchKillAdminTerminals: (ids: string[]) =>
		request<{ results: { id: string; ok: boolean; error?: string }[] }>(
			"/admin/terminals/batch-kill",
			{ method: "POST", body: JSON.stringify({ ids }) },
		),
	killOrphanSocket: (terminalId: string) =>
		request<ApiEntity>("/admin/terminals/kill-orphan", {
			method: "POST",
			body: JSON.stringify({ terminalId }),
		}),
	reattachTerminal: (id: string) =>
		request<ApiEntity>(`/admin/terminals/${id}/reattach`, { method: "POST" }),
};
