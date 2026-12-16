import { expect, mock, test } from "bun:test";
import { SQL } from "bun";
import { migrate } from "drizzle-orm/bun-sql/migrator";
import { withPostgres } from "../../../tests/db/pg-test-harness";
import { sqlite } from "../../db";
import { createPostgresClient } from "../../db/postgres-client";
import {
	type ContextQuery,
	postgresContextQuery,
	sqliteContextQuery,
} from "../context-composition-history";
import {
	adoptPersistedConversationIdentity,
	claimConversationIdentity,
	createConversationIdentityStore,
	ensureConversationIdentityPersisted,
	type IdentityClaimTransaction,
	isConversationIdentityChanged,
	postgresIdentityClaimTransaction,
} from "../narrator-conversation-identity";
import {
	type ActiveNarrator,
	activeNarrators,
	resetActiveUpstreamSession,
	withNarratorMutationAdmission,
} from "../narrator-session-state";

function deferred() {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

async function seed(query: ContextQuery, id: string, identity: string | null = null) {
	await query.run(
		`INSERT INTO narrators (id, variant, status, api_conversation_id, created_at, updated_at)
		 VALUES (?, 'primary', 'idle', ?, 'now', 'now')`,
		[id, identity],
	);
}

/** The same contract runs against real SQLite and PostgreSQL adapters. Only the
 * scheduling gate is synthetic; every read, successful/failed CAS and clear hits SQL.
 */
async function identityContract(
	query: ContextQuery,
	other: ContextQuery,
	claims: { query?: IdentityClaimTransaction; other?: IdentityClaimTransaction } = {},
) {
	const store = createConversationIdentityStore(query, claims.query);
	const recoveredStore = createConversationIdentityStore(other, claims.other);
	await seed(query, "first");
	const active = {
		conversationId: "first-request",
		_persistedConversationId: null as string | null,
	};
	let outbound = 0;
	const send = async (
		id: string,
		current: Pick<ActiveNarrator, "conversationId" | "_persistedConversationId">,
		storage = store,
	) => {
		const identity = await withNarratorMutationAdmission(id, () =>
			claimConversationIdentity(storage, id, current),
		);
		outbound++;
		return identity;
	};
	const initial = await store.read("first");
	expect(await send("first", active)).toBe("first-request");
	// Simulate cold recovery with a new store and new active object before teardown.
	const recovered = await recoveredStore.read("first");
	expect(recovered.conversationId).toBe("first-request");
	expect(recovered.revision).toBe(initial.revision);
	expect(
		await send("first", {
			conversationId: recovered.conversationId as string,
			_persistedConversationId: recovered.conversationId,
		}),
	).toBe("first-request");
	expect(outbound).toBe(2);

	await seed(query, "delayed");
	const delayedActive = {
		conversationId: "delayed-id",
		_persistedConversationId: null as string | null,
	};
	const entered = deferred();
	const release = deferred();
	const pending = send("delayed", delayedActive, {
		...store,
		async claim(...args) {
			entered.resolve();
			await release.promise;
			return store.claim(...args);
		},
	});
	await entered.promise;
	expect(outbound).toBe(2);
	expect(delayedActive._persistedConversationId).toBeNull();
	expect((await recoveredStore.read("delayed")).conversationId).toBeNull();
	let mutationEntered = false;
	const mutation = withNarratorMutationAdmission("delayed", async () => {
		mutationEntered = true;
	});
	await Promise.resolve();
	expect(mutationEntered).toBe(false);
	release.resolve();
	expect(await pending).toBe("delayed-id");
	await mutation;
	expect(mutationEntered).toBe(true);
	expect(outbound).toBe(3);

	for (const old of [null, "old-id"]) {
		const id = old === null ? "null-aba" : "old-identity";
		await seed(query, id, old);
		const stale = { conversationId: "stale-candidate", _persistedConversationId: old };
		const before = await store.read(id);
		const raced = {
			...store,
			async claim(...args: Parameters<typeof store.claim>) {
				// Real context-summary trigger moves model_history_revision even for null -> null.
				await other.run(
					"UPDATE narrators SET api_conversation_id = NULL, context_summary = ? WHERE id = ?",
					["compacted history", id],
				);
				return store.claim(...args);
			},
		};
		await expect(send(id, stale, raced)).rejects.toThrow("Conversation identity changed");
		expect(outbound).toBe(3);
		expect(stale._persistedConversationId).toBe(old);
		expect((await store.read(id)).conversationId).toBeNull();
		expect((await store.read(id)).revision).not.toBe(before.revision);
		// A delayed writer still holding the pre-clear revision cannot resurrect the id.
		expect(await store.claim(id, stale.conversationId, before)).toBe(false);
		expect((await store.read(id)).conversationId).toBeNull();
	}

	await seed(query, "lost-id", "other-owner");
	const lost = { conversationId: "candidate", _persistedConversationId: null };
	await expect(send("lost-id", lost)).rejects.toThrow("Conversation identity changed");
	expect(lost._persistedConversationId).toBeNull();
	expect((await store.read("lost-id")).conversationId).toBe("other-owner");
	await expect(send("missing-row", lost)).rejects.toThrow();
	expect(outbound).toBe(3);

	for (const failAt of ["read", "claim"] as const) {
		const id = `storage-${failAt}`;
		await seed(query, id);
		const failed = { conversationId: "not-sent", _persistedConversationId: null };
		const brokenQuery: Pick<ContextQuery, "get"> = {
			async get<T>(statement: string, bindings: Parameters<ContextQuery["get"]>[1]) {
				if (statement.includes("FOR NO KEY UPDATE")) return query.get<T>(statement, bindings);
				if ((failAt === "read") === statement.startsWith("SELECT"))
					return query.get<T>("SELECT id FROM missing_conversation_identity_table", []);
				return query.get<T>(statement, bindings);
			},
		};
		const broken = createConversationIdentityStore(
			brokenQuery,
			claims.query && ((claim) => claim(brokenQuery)),
		);
		await expect(send(id, failed, broken)).rejects.toThrow();
		expect(failed._persistedConversationId).toBeNull();
		expect((await store.read(id)).conversationId).toBeNull();
		expect(outbound).toBe(3);
	}

	// An intentional compact reset keeps the live cache key; the NEXT request
	// claims it against the new revision rather than changing an epoch/UUID.
	await seed(query, "compact", "stable-key");
	const live = {
		alive: true,
		conversationId: "stable-key",
		_persistedConversationId: "stable-key",
	} as ActiveNarrator;
	activeNarrators.set("compact", live);
	try {
		await withNarratorMutationAdmission("compact", async () => {
			await other.run(
				"UPDATE narrators SET api_conversation_id = NULL, context_summary = ? WHERE id = ?",
				["new compact", "compact"],
			);
			resetActiveUpstreamSession("compact", { persistedIdentityCleared: true });
		});
		expect(live.conversationId).toBe("stable-key");
		expect(live._persistedConversationId).toBeNull();
		expect((await store.read("compact")).conversationId).toBeNull();
		expect(await send("compact", live)).toBe("stable-key");
		expect(live._resetUpstreamSessionOnNextRequest).toBe(true);
		expect((await store.read("compact")).conversationId).toBe("stable-key");
	} finally {
		activeNarrators.delete("compact");
	}
}

test("SQLite: identity is durable before send; delayed/failed/ABA claims fail closed", async () => {
	await identityContract(sqliteContextQuery(sqlite), sqliteContextQuery(sqlite));
});

test("production admission rejects a displaced or aborted session before touching identity", async () => {
	await seed(sqliteContextQuery(sqlite), "not-current");
	const active = {
		alive: true,
		conversationId: "not-sent",
		_persistedConversationId: null,
		abortController: new AbortController(),
	} as ActiveNarrator;
	await expect(ensureConversationIdentityPersisted("not-current", active)).rejects.toThrow(
		"Conversation identity changed",
	);
	activeNarrators.set("not-current", active);
	try {
		active.abortController.abort(new Error("stopped"));
		await expect(ensureConversationIdentityPersisted("not-current", active)).rejects.toThrow(
			"stopped",
		);
		expect(active._persistedConversationId).toBeNull();
	} finally {
		activeNarrators.delete("not-current");
	}
});

test("a claim lost to an uncooperative identity clear is recovered by adopting, not repeated forever", async () => {
	// A history writer cleared the durable identity without resetting this session's
	// baseline (only compact/revert call resetActiveUpstreamSession).
	await seed(sqliteContextQuery(sqlite), "cleared-elsewhere", null);
	const active = {
		alive: true,
		conversationId: "live-key",
		_persistedConversationId: "pre-edit-key",
		abortController: new AbortController(),
	} as ActiveNarrator;
	activeNarrators.set("cleared-elsewhere", active);
	try {
		const lost = await ensureConversationIdentityPersisted("cleared-elsewhere", active).catch(
			(error: unknown) => error,
		);
		expect(isConversationIdentityChanged(lost)).toBe(true);
		// Without adoption every later claim would lose the same way.
		await expect(ensureConversationIdentityPersisted("cleared-elsewhere", active)).rejects.toThrow(
			"Conversation identity changed",
		);
		await adoptPersistedConversationIdentity("cleared-elsewhere", active);
		expect(active._persistedConversationId).toBeNull();
		// The cleared identity means the upstream session must not be continued.
		expect(active._resetUpstreamSessionOnNextRequest).toBe(true);
		expect(await ensureConversationIdentityPersisted("cleared-elsewhere", active)).toBe("live-key");
		const store = createConversationIdentityStore(sqliteContextQuery(sqlite));
		expect((await store.read("cleared-elsewhere")).conversationId).toBe("live-key");
	} finally {
		activeNarrators.delete("cleared-elsewhere");
	}
});

test("adoption refuses a displaced session", async () => {
	await seed(sqliteContextQuery(sqlite), "displaced-adopt", null);
	const active = {
		alive: true,
		conversationId: "live-key",
		_persistedConversationId: "stale",
		abortController: new AbortController(),
	} as ActiveNarrator;
	await expect(adoptPersistedConversationIdentity("displaced-adopt", active)).rejects.toThrow(
		"Conversation identity changed",
	);
	expect(active._persistedConversationId).toBe("stale");
});

test("PostgreSQL: first-send identity and revision CAS survive independent connections", async () => {
	const realDbModule = { ...(await import("../../db")) };
	let callbackError: unknown;
	let completed = false;
	const result = await withPostgres(async ({ port, credentials }) => {
		const url = `postgres://${encodeURIComponent(credentials.user)}:${encodeURIComponent(credentials.password)}@127.0.0.1:${port}/${credentials.database}`;
		const client = createPostgresClient({ driver: "bun-sql", url, max: 1 });
		const independent = new SQL(url, { max: 1 });
		try {
			await migrate(client.db, { migrationsFolder: "drizzle-postgres" });
			mock.module("../../db", () => ({
				...realDbModule,
				activeDatabaseBackend: "postgres",
				postgresRuntime: { client },
				db: new Proxy(
					{},
					{
						get() {
							throw new Error("PG admission must not read SQLite ORM");
						},
					},
				),
				sqlite: new Proxy(
					{},
					{
						get() {
							throw new Error("PG identity must not read SQLite");
						},
					},
				),
			}));
			await identityContract(postgresContextQuery(client.sql), postgresContextQuery(independent), {
				query: postgresIdentityClaimTransaction(client.sql),
				other: postgresIdentityClaimTransaction(independent),
			});
			// A history append that holds the narrator row and bumps the runtime row commits while
			// the claim waits: the claim must see the new revision and lose, not its old snapshot.
			const pg = postgresContextQuery(client.sql);
			await seed(pg, "race");
			const raceStore = createConversationIdentityStore(
				pg,
				postgresIdentityClaimTransaction(client.sql),
			);
			const expected = await raceStore.read("race");
			let claim: Promise<boolean> | undefined;
			await independent.begin(async (tx) => {
				await tx.unsafe("UPDATE narrators SET updated_at = 'publishing' WHERE id = 'race'");
				await tx.unsafe(
					`INSERT INTO narrator_runtime (narrator_id, model_history_revision)
					 SELECT id, model_history_revision + 1 FROM narrators WHERE id = 'race' FOR NO KEY UPDATE
					 ON CONFLICT (narrator_id) DO UPDATE SET model_history_revision = narrator_runtime.model_history_revision + 1`,
				);
				claim = raceStore.claim("race", "raced-request", expected);
				await Bun.sleep(200);
			});
			expect(await claim).toBe(false);
			expect((await raceStore.read("race")).conversationId).toBeNull();
			expect((await raceStore.read("race")).revision).not.toBe(expected.revision);
			await seed(postgresContextQuery(client.sql), "pg-production");
			const active = {
				alive: true,
				conversationId: "pg-durable",
				_persistedConversationId: null,
				abortController: new AbortController(),
			} as ActiveNarrator;
			activeNarrators.set("pg-production", active);
			try {
				expect(await ensureConversationIdentityPersisted("pg-production", active)).toBe(
					"pg-durable",
				);
				expect(
					(
						await createConversationIdentityStore(postgresContextQuery(independent)).read(
							"pg-production",
						)
					).conversationId,
				).toBe("pg-durable");
			} finally {
				activeNarrators.delete("pg-production");
			}
			completed = true;
		} catch (error) {
			callbackError = error;
			throw error;
		} finally {
			mock.module("../../db", () => realDbModule);
			await independent.close();
			await client.close();
		}
	});
	if (callbackError) throw callbackError;
	if (!completed)
		throw new Error(`PostgreSQL identity contract did not run: ${JSON.stringify(result)}`);
}, 120_000);
