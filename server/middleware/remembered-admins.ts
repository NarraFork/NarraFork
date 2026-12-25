/**
 * The administrator sessions this process verified lately, so `requireDiagnosticsAdmin`
 * (`auth.ts`) can open the read-only diagnostics while the database cannot be read.
 *
 * WHY
 * ---
 * Every request checks its session against the database, so when the database is locked the pages
 * that explain the lock fail with the very error they are meant to explain. The reports themselves
 * are all in memory; only the session check needs the database.
 *
 * The normal live check always runs first and decides whenever it can: a missing, expired or
 * revoked session, or one that is no longer an administrator's, is refused as everywhere else.
 * Only when that read itself fails (locked, reader pool full, disk error) does an administrator
 * session verified in the last {@link REMEMBERED_ADMIN_MAX_AGE_MS} pass, on these routes alone. It is kept by token hash, in memory only, and dropped at the first `auth:changed`
 * for its user (logout, sign-out everywhere, role change, deletion).
 *
 * Never use this for a route that reads user content or changes anything.
 */
import { ABSOLUTE_SESSION_MAX_SECONDS } from "@shared/session-auth";
import type { SessionPayload } from "../lib/auth";
import { eventBus } from "../lib/event-bus";
import { hotSafe } from "../lib/hot-safe";
import { hashSessionToken } from "../lib/session-token-hash";

/** How long after its last live check an administrator session may still open the diagnostics. */
export const REMEMBERED_ADMIN_MAX_AGE_MS = 60 * 60_000;
const MAX_REMEMBERED = 64;

interface RememberedAdmin {
	readonly payload: SessionPayload;
	readonly verifiedAt: number;
}

const state = hotSafe("narrafork.diagnosticsAuth", () => ({
	admins: new Map<string, RememberedAdmin>(),
	/** Bumped by every `auth:changed`, so a check that started before one is not remembered. */
	generation: 0,
	unsubscribe: undefined as (() => void) | undefined,
}));

function onAuthChanged(event: { userId?: string }): void {
	state.generation++;
	for (const [key, admin] of state.admins)
		if (!event.userId || admin.payload.sub === event.userId) state.admins.delete(key);
}

state.unsubscribe?.();
eventBus.on("auth:changed", onAuthChanged);
state.unsubscribe = () => eventBus.off("auth:changed", onAuthChanged);

/** Read before a live session check; pass it to {@link rememberSessionCheck} afterwards. */
export function sessionCheckGeneration(): number {
	return state.generation;
}

/**
 * Record what a live session check found: an administrator's session is remembered, anything else
 * (another role, or `null` for a session the database refused) is forgotten.
 */
export function rememberSessionCheck(
	token: string,
	payload: SessionPayload | null,
	generation: number,
	now: number = Date.now(),
): void {
	const key = hashSessionToken(token);
	state.admins.delete(key);
	if (payload?.role !== "admin" || !payload.sid || generation !== state.generation) return;
	state.admins.set(key, { payload, verifiedAt: now });
	if (state.admins.size > MAX_REMEMBERED) {
		const oldest = state.admins.keys().next().value;
		if (oldest !== undefined) state.admins.delete(oldest);
	}
}

/** The administrator session last verified for `token`, while it may still stand in. */
export function rememberedAdmin(
	token: string,
	now: number = Date.now(),
): SessionPayload | undefined {
	const admin = state.admins.get(hashSessionToken(token));
	if (!admin) return undefined;
	const { payload, verifiedAt } = admin;
	const seconds = Math.floor(now / 1000);
	const expired =
		payload.exp <= seconds ||
		(payload.sessionStart !== undefined &&
			seconds - payload.sessionStart >= ABSOLUTE_SESSION_MAX_SECONDS);
	return expired || now - verifiedAt > REMEMBERED_ADMIN_MAX_AGE_MS ? undefined : payload;
}

export function resetRememberedAdminsForTests(): void {
	state.admins.clear();
}
