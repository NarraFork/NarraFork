import type { SQL } from "bun";
import { withRunDbRetry } from "../lib/db-resilience";
import { AppError, NotFoundError } from "../lib/errors";
import {
	type ContextQuery,
	postgresContextQuery,
	sqliteContextQuery,
} from "./context-composition-history";
import { modelHistoryRevisionSql } from "./narrator-runtime-counters";
import {
	type ActiveNarrator,
	activeNarrators,
	withNarratorMutationAdmission,
} from "./narrator-session-state";

export interface ConversationIdentitySnapshot {
	conversationId: string | null;
	revision: string;
}

type LiveIdentity = Pick<ActiveNarrator, "conversationId" | "_persistedConversationId">;

const IDENTITY_CHANGED = "CONVERSATION_IDENTITY_CHANGED";

function moved(): AppError {
	return new AppError(
		"Conversation identity changed during request preparation; prepare again",
		409,
		IDENTITY_CHANGED,
	);
}

/** The claim lost to a concurrent history/identity write: re-prepare, do not fail the turn. */
export function isConversationIdentityChanged(error: unknown): boolean {
	return error instanceof AppError && error.code === IDENTITY_CHANGED;
}

/** Two indexed, one-row operations, using the existing cross-backend query adapter.
 * The revision is read, and compared, as text to preserve PostgreSQL bigint precision (and
 * because SQLite gives the side-row-or-legacy expression no integer affinity). No SQLite
 * transaction stays open across awaits, and claiming an identity does not rotate a prefix epoch.
 *
 * On PostgreSQL the revision lives on another row (`narrator_runtime`) than the one the claim
 * updates. A READ COMMITTED UPDATE that waits for the narrator row re-reads only that row, so
 * the claim first takes the row lock (every model-history bump holds it until commit) and then
 * checks the revision in a fresh statement, inside one short transaction (`postgresClaim`).
 */
export function createConversationIdentityStore(
	query: Pick<ContextQuery, "get">,
	postgresClaim?: IdentityClaimTransaction,
) {
	return {
		async read(narratorId: string): Promise<ConversationIdentitySnapshot> {
			const row = await query.get<ConversationIdentitySnapshot>(
				`SELECT n.api_conversation_id AS "conversationId",
				 CAST(${modelHistoryRevisionSql("n")} AS TEXT) AS revision FROM narrators n WHERE n.id = ?`,
				[narratorId],
			);
			if (!row) throw new NotFoundError("Narrator", narratorId);
			return row;
		},
		async claim(
			narratorId: string,
			next: string,
			expected: ConversationIdentitySnapshot,
		): Promise<boolean> {
			const statement = `UPDATE narrators SET api_conversation_id = ?, updated_at = ?
				 WHERE id = ? AND CAST(${modelHistoryRevisionSql("narrators")} AS TEXT) = ? AND
				 ${expected.conversationId === null ? "api_conversation_id IS NULL" : "api_conversation_id = ?"}
				 RETURNING id`;
			const bindings = [
				next,
				new Date().toISOString(),
				narratorId,
				expected.revision,
				...(expected.conversationId === null ? [] : [expected.conversationId]),
			];
			// One autocommit compare-and-set: an attempt that lost the lock changed nothing.
			if (!postgresClaim)
				return (
					(await withRunDbRetry("conversationIdentity.claim", () =>
						query.get<{ id: string }>(statement, bindings),
					)) !== null
				);
			return postgresClaim(async (tx) => {
				await tx.get("SELECT id FROM narrators WHERE id = ? FOR NO KEY UPDATE", [narratorId]);
				return (await tx.get<{ id: string }>(statement, bindings)) !== null;
			});
		},
	};
}

/** Runs a PostgreSQL claim in one transaction on the networked driver (never SQLite). */
export type IdentityClaimTransaction = (
	claim: (tx: Pick<ContextQuery, "get">) => Promise<boolean>,
) => Promise<boolean>;

export function postgresIdentityClaimTransaction(sql: SQL): IdentityClaimTransaction {
	return (claim) => sql.begin((tx) => claim(postgresContextQuery(tx as unknown as SQL)));
}

/** Call only inside the narrator's mutation admission. A failed claim never changes
 * the in-memory persistence baseline. This must finish before any provider request;
 * teardown must NOT retry it, especially after compact cleared the durable identity.
 */
export async function claimConversationIdentity(
	store: ReturnType<typeof createConversationIdentityStore>,
	narratorId: string,
	active: LiveIdentity,
	assertCurrent: () => void = () => {},
): Promise<string> {
	assertCurrent();
	const expectedId = active._persistedConversationId ?? null;
	const next = active.conversationId;
	const expected = await store.read(narratorId);
	assertCurrent();
	if (
		expected.conversationId !== expectedId ||
		active.conversationId !== next ||
		(active._persistedConversationId ?? null) !== expectedId
	)
		throw moved();
	if (expected.conversationId === next) return next;
	if (!(await store.claim(narratorId, next, expected))) throw moved();
	assertCurrent();
	if (active.conversationId !== next || (active._persistedConversationId ?? null) !== expectedId)
		throw moved();
	active._persistedConversationId = next;
	return next;
}

async function productionStore() {
	const database = await import("../db");
	if (database.activeDatabaseBackend === "postgres") {
		if (!database.postgresRuntime) throw new AppError("PostgreSQL runtime is not connected", 503);
		const sql = database.postgresRuntime.client.sql;
		return createConversationIdentityStore(
			postgresContextQuery(sql),
			postgresIdentityClaimTransaction(sql),
		);
	}
	return createConversationIdentityStore(sqliteContextQuery(database.sqlite));
}

function currentGuard(narratorId: string, active: ActiveNarrator) {
	return () => {
		active.abortController.signal.throwIfAborted();
		if (!active.alive || activeNarrators.get(narratorId) !== active) throw moved();
	};
}

/** Production entry: share the short admission used by history/ownership mutations. */
export async function ensureConversationIdentityPersisted(
	narratorId: string,
	active: ActiveNarrator,
): Promise<string> {
	return withNarratorMutationAdmission(narratorId, async () => {
		const assertCurrent = currentGuard(narratorId, active);
		assertCurrent();
		return claimConversationIdentity(await productionStore(), narratorId, active, assertCurrent);
	});
}

/**
 * The step that makes "prepare again" possible after a lost claim. A history writer
 * (compact, revert, message edit/delete) clears or replaces the durable identity to say
 * "what was sent upstream no longer matches history". Writers that hold this session
 * update its baseline themselves (`resetActiveUpstreamSession`); for any that did not,
 * a claim against the stale baseline fails forever. Adopting the durable value as the
 * baseline, with a fresh upstream session, is exactly that cooperative reset. The caller
 * must then rebuild the request from current history before claiming again: the claim
 * still refuses to send a request prepared before the write.
 */
export async function adoptPersistedConversationIdentity(
	narratorId: string,
	active: ActiveNarrator,
): Promise<void> {
	await withNarratorMutationAdmission(narratorId, async () => {
		const assertCurrent = currentGuard(narratorId, active);
		assertCurrent();
		const durable = await (await productionStore()).read(narratorId);
		assertCurrent();
		active._persistedConversationId = durable.conversationId;
		active._resetUpstreamSessionOnNextRequest = true;
	});
}

/** Lost claims re-prepared before the conflict is reported; each one re-reads history. */
export const CONVERSATION_IDENTITY_REPREPARE_ATTEMPTS = 3;
