/**
 * Route-level narrator access checks.
 *
 * A thin bridge between Hono's request context and `narrator-acl`, so handlers
 * express intent ("this needs write") instead of re-deriving the principal.
 *
 * Lives in `lib/` rather than in a route file because several routers mounted
 * under `/api/narrators` need it — `routes/narrators.ts`, `routes/spec.ts` — plus
 * anything else keyed by narrator id (terminals, plugin surfaces).
 */

import type { Context } from "hono";
import {
	assertNarratorAccess,
	loadNarratorForAccess,
	loadNarratorGateForAccess,
	type NarratorAccessNeed,
	type NarratorAclRow,
	type NarratorPrincipal,
} from "../services/narrator-acl";
import type { SessionPayload } from "./auth";
import { NotFoundError } from "./errors";

/**
 * The requesting principal, taken from the verified session/OAuth payload.
 *
 * Never reads a user id out of the body or query: those are attacker-controlled,
 * and one such slip would make the entire mechanism decorative.
 */
export function narratorPrincipalOf(c: Context): NarratorPrincipal {
	const user = c.get("user") as SessionPayload | undefined;
	// A missing principal means this route was reached without the auth middleware.
	// Resolving to an id that matches nothing (and no admin flag) makes that mistake
	// fail closed — the predicates then hide everything private — instead of throwing
	// a 500 that says nothing about the real problem, or worse, granting access.
	if (!user?.sub) return { userId: "", isAdmin: false };
	return { userId: user.sub, isAdmin: user.role === "admin" };
}

/**
 * Load the narrator named by `:id` and confirm the caller may use it.
 *
 * Throws NotFoundError both when it does not exist and when it is not theirs, so
 * a caller cannot probe for ids. Use `"write"` for anything that drives the
 * session (sending, interrupting, rolling back, changing settings, opening a
 * terminal) and `"read"` for pure inspection.
 */
export async function requireNarratorAccess(
	c: Context,
	narratorId: string,
	need: NarratorAccessNeed,
) {
	const row = await loadNarratorForAccess(narratorId, narratorPrincipalOf(c), need);
	// Only explicit synchronous-phase consumers may reuse this snapshot. Calling
	// requireNarratorAccess again always reloads: writes and post-await guards rely on it.
	c.set("authorizedNarrator", { row, need, principal: narratorPrincipalOf(c) });
	return row;
}

/** Request-local snapshot only: do not use after a write or asynchronous work. */
export function getAuthorizedNarrator(c: Context, narratorId: string, need: NarratorAccessNeed) {
	const cached = c.get("authorizedNarrator") as
		| {
				row: Awaited<ReturnType<typeof loadNarratorForAccess>>;
				need: NarratorAccessNeed;
				principal: NarratorPrincipal;
		  }
		| undefined;
	const principal = narratorPrincipalOf(c);
	if (
		!cached ||
		cached.row.id !== narratorId ||
		cached.principal.userId !== principal.userId ||
		cached.principal.isAdmin !== principal.isAdmin ||
		(need === "write" && cached.need !== "write")
	)
		return undefined;
	return cached.row;
}

type NarratorGateRow = Awaited<ReturnType<typeof loadNarratorGateForAccess>>;

/**
 * {@link requireNarratorAccess} without the narrator: reads only the access columns (and
 * `workspaceRevision`), never the wide row. For the router's `/:id/*` gate, which runs on
 * every narrator request, and for handlers that re-check access and throw the row away.
 * Uncached like its full counterpart: every call reads the current access state.
 */
export async function requireNarratorGateAccess(
	c: Context,
	narratorId: string,
	need: NarratorAccessNeed,
): Promise<NarratorGateRow> {
	const principal = narratorPrincipalOf(c);
	const row = await loadNarratorGateForAccess(narratorId, principal, need);
	c.set("authorizedNarratorGate", { row, need, principal });
	return row;
}

/**
 * The gate snapshot {@link requireNarratorGateAccess} took for this request, under the same
 * rules as {@link getAuthorizedNarrator}: same id and principal, and a read never stands in
 * for a write. Request-local; do not use after a write or asynchronous work.
 */
export function getAuthorizedNarratorGate(
	c: Context,
	narratorId: string,
	need: NarratorAccessNeed,
): NarratorGateRow | undefined {
	const cached = c.get("authorizedNarratorGate") as
		| { row: NarratorGateRow; need: NarratorAccessNeed; principal: NarratorPrincipal }
		| undefined;
	const principal = narratorPrincipalOf(c);
	if (
		!cached ||
		cached.row.id !== narratorId ||
		cached.principal.userId !== principal.userId ||
		cached.principal.isAdmin !== principal.isAdmin ||
		(need === "write" && cached.need !== "write")
	)
		return undefined;
	return cached.row;
}

/** Same as requireNarratorAccess but for a row the handler already loaded. */
export async function requireAccessToNarratorRow(
	c: Context,
	row: NarratorAclRow,
	need: NarratorAccessNeed,
): Promise<void> {
	await assertNarratorAccess(row, narratorPrincipalOf(c), need);
}

/** Read `:id` from the route and assert access in one step. */
export async function requireNarratorParamAccess(c: Context, need: NarratorAccessNeed) {
	return await requireNarratorAccess(c, c.req.param("id") ?? "", need);
}

/**
 * Authorize a route keyed by something other than a narrator id — a permission
 * request, a tool call, a whitelist entry — by resolving which narrator owns it.
 *
 * These routes are the easy ones to miss: their path carries no narrator id, so
 * the router-level gate cannot see them, yet approving a permission request or
 * editing a command whitelist affects a session just as directly as posting a
 * message.
 *
 * An unresolvable owner is refused: a request id that matches nothing is reported
 * the same way as one belonging to someone else.
 */
export async function requireOwningNarratorAccess(
	c: Context,
	resolveNarratorId: () => Promise<string | null | undefined>,
	need: NarratorAccessNeed,
): Promise<void> {
	const narratorId = await resolveNarratorId();
	if (!narratorId) throw new NotFoundError("Narrator", "unknown");
	await requireNarratorGateAccess(c, narratorId, need);
}
