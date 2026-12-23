/**
 * Per-user git commit identity.
 *
 * NarraFork is a multi-user deployment where every commit — whether the model
 * runs `git commit` through the Bash tool, or the Git panel commits through
 * `gitService` — used to land under the HOST machine's global
 * `user.name`/`user.email`. With several people driving the same server that
 * makes the whole history look like one author's work.
 *
 * The fix is to pass the acting person's identity through the environment
 * (`GIT_AUTHOR_*` / `GIT_COMMITTER_*`), which git honours above any config file.
 *
 * Authority is per-TURN, not per-narrator: a narrator has no fixed owner, and
 * whoever sent the message that made the agent work is the person who authored
 * the resulting commits. `narrators.ownerUserId` is only a fallback for turns
 * with no triggering user (background continuations, scheduled tasks).
 *
 * A user keeps several identities (`user_git_identities`) and may pick, per
 * narrator, which one their own turns commit under
 * (`narrator_git_identity_bindings`). Resolution is: the acting user's pick for
 * that narrator → their pick for the sidebar folder it sits in → for a subagent,
 * the same two steps on the session that launched it, up to the main session →
 * that user's default identity → nothing, which inherits the host config. The pick
 * is keyed by (user × narrator) on purpose: two people driving the same narrator
 * each keep their own pick, and neither can see or overwrite the other's.
 *
 * Deliberately NOT used by `worktree-tree-snapshot.ts`: those commits are
 * NarraFork's own bookkeeping and must stay a pure function of their content,
 * so they keep a fixed synthetic identity.
 */

/** A usable git identity. Both halves are required — see {@link buildGitIdentityEnv}. */
export interface GitIdentity {
	name: string;
	email: string;
}

/** The four `GIT_*` variables that pin both author and committer. */
export type GitIdentityEnv = Record<string, string>;

/**
 * Characters that cannot appear in a git ident.
 *
 * `<`/`>` delimit the email in the ident line and a newline ends the line
 * outright, so either one produces a syntactically corrupt commit object rather
 * than a mis-attributed one. Rejecting the identity (and thereby falling back to
 * the host config) is strictly better than writing a broken commit.
 */
const INVALID_IDENT_CHARS = /[<>\n\r]/;

/**
 * Trim and validate one half of an identity, or null when it cannot be used.
 *
 * Shared by the read path here and by the write path
 * (`services/git-identities.ts`), so "what counts as a usable half" has exactly
 * one definition: everything that reaches git has already been through this.
 */
export function normalizeGitIdentPart(value: string | null | undefined): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	if (INVALID_IDENT_CHARS.test(trimmed)) return null;
	return trimmed;
}

/**
 * Build the environment overrides for an identity, or null when it cannot be used.
 *
 * Two properties this function exists to guarantee:
 *
 * 1. **Atomic.** A half-filled identity yields null, never a partial env. Git
 *    treats `GIT_AUTHOR_NAME=""` as a hard error (`fatal: empty ident name not
 *    allowed`), so injecting an empty string does not degrade to the host
 *    identity — it makes every commit fail outright.
 * 2. **Author and committer together.** Setting only `GIT_AUTHOR_*` leaves the
 *    committer resolving from the host config, which is exactly the shared
 *    identity this module exists to stop appearing in history.
 *
 * No `GIT_AUTHOR_DATE`/`GIT_COMMITTER_DATE`: a commit's time should be the real
 * time it was made.
 */
export function buildGitIdentityEnv(
	identity: Partial<GitIdentity> | null | undefined,
): GitIdentityEnv | null {
	if (!identity) return null;
	const name = normalizeGitIdentPart(identity.name);
	const email = normalizeGitIdentPart(identity.email);
	if (!name || !email) return null;
	return {
		GIT_AUTHOR_NAME: name,
		GIT_AUTHOR_EMAIL: email,
		GIT_COMMITTER_NAME: name,
		GIT_COMMITTER_EMAIL: email,
	};
}

/**
 * The acting user for a turn: whoever triggered it, else the narrator's owner.
 *
 * Same shape and reasoning as `resolveSubagentActingUserId` in `fast-mode.ts` —
 * several paths start a turn without a triggering user, and falling back to a
 * real person beats degrading to "no identity at all".
 */
export function resolveActingGitUserId(
	turnUserId: string | null | undefined,
	ownerUserId: string | null | undefined,
): string | null {
	return turnUserId ?? ownerUserId ?? null;
}

/**
 * Load database dependencies only when an identity is actually queried, so
 * importing this module (e.g. from a unit test of the pure builders above)
 * never opens a database connection. Mirrors `lib/fast-mode.ts`.
 */
async function createIdentityQueryDependencies() {
	const [
		{ and, asc, desc, eq, isNotNull },
		{ db },
		{ readQuery },
		{
			folderGitIdentityBindings,
			narratorGitIdentityBindings,
			narrators,
			userGitIdentities,
			userRecentTabs,
		},
	] = await Promise.all([
		import("drizzle-orm"),
		import("../db"),
		import("../db/worker-read"),
		import("../db/schema"),
	]);
	return {
		db,
		readQuery,
		eq,
		and,
		asc,
		desc,
		isNotNull,
		narrators,
		narratorGitIdentityBindings,
		userGitIdentities,
		folderGitIdentityBindings,
		userRecentTabs,
	};
}

let identityQueryDependencies: ReturnType<typeof createIdentityQueryDependencies> | undefined;

function loadIdentityQueryDependencies() {
	identityQueryDependencies ??= createIdentityQueryDependencies();
	return identityQueryDependencies;
}

/**
 * Short-lived memo of resolved identities.
 *
 * The Bash tool resolves an identity on every single call, and this runs on the
 * server's one JS thread. Each entry is a primary-key-shaped lookup — well
 * inside what the main thread should do — but a burst of tool calls turns it
 * into needless repeated reads. A 30 s TTL keeps that flat while staying short
 * enough that a stale entry is never surprising; edits evict their own entries
 * immediately (see {@link invalidateGitIdentityCache}).
 *
 * Three kinds of entries share the map: `user:<id>` for the user's default,
 * `pick:<narratorId>:<userId>` for a narrator pick, and `folder:<folderId>:<userId>`
 * for a folder pick. `null` is cached in all of them: "nothing configured" and "no
 * pick" are common cases and must not re-query on every command.
 */
const IDENTITY_CACHE_TTL_MS = 30_000;
let identityCacheRevision = 0;
const identityCache = new Map<string, { identity: GitIdentity | null; expiresAt: number }>();

const userCacheKey = (userId: string) => `user:${userId}`;
// Narrator ids are nanoid-derived and never contain the separator.
const pickCacheKey = (narratorId: string, userId: string) => `pick:${narratorId}:${userId}`;
// Folder ids are nanoid-derived too, so the prefix is what keeps the shapes apart.
const folderCacheKey = (folderId: string, userId: string) => `folder:${folderId}:${userId}`;
const folderOfCacheKey = (narratorId: string, userId: string) => `folderOf:${narratorId}:${userId}`;

/** 会话 → 它所处的侧栏文件夹。与身份缓存分开放，因为这里的值不是身份。 */
const folderOfCache = new Map<string, { folderId: string | null; expiresAt: number }>();

/**
 * 子代理 → 启动它的会话；主会话（含 fork）是 null。只存这条关系，不存父会话选了哪个身份：
 * 父会话的选择仍走它自己的 `pick:`/`folder:` 条目，改动时失效那一条，子代理就同时跟上。
 */
const launchedByCache = new Map<string, { parentId: string | null; expiresAt: number }>();

/**
 * Drop one user's cached default identity and every pick they made, or the whole
 * cache when no user is named. Called whenever their identities or picks change:
 * a user who just fixed their name must not keep committing under the old one.
 */
export function invalidateGitIdentityCache(userId?: string | null): void {
	identityCacheRevision++;
	if (!userId) {
		identityCache.clear();
		folderOfCache.clear();
		launchedByCache.clear();
		return;
	}
	identityCache.delete(userCacheKey(userId));
	const suffix = `:${userId}`;
	for (const key of identityCache.keys()) {
		if ((key.startsWith("pick:") || key.startsWith("folder:")) && key.endsWith(suffix)) {
			identityCache.delete(key);
		}
	}
	invalidateNarratorFolderCache(userId);
}

/** Drop cached narrator→folder lookups after any sidebar layout mutation for this user. */
export function invalidateNarratorFolderCache(userId: string): void {
	identityCacheRevision++;
	const suffix = `:${userId}`;
	for (const key of folderOfCache.keys()) {
		if (key.endsWith(suffix)) folderOfCache.delete(key);
	}
}

/** Drop one user's narrated pick. Called when that pick (not their identities) changes. */
export function invalidateNarratorGitIdentityPickCache(narratorId: string, userId: string): void {
	identityCacheRevision++;
	identityCache.delete(pickCacheKey(narratorId, userId));
}

/** Drop one folder's cached pick. The narrator→folder lookup itself is unaffected. */
export function invalidateFolderGitIdentityPickCache(folderId: string, userId: string): void {
	identityCacheRevision++;
	identityCache.delete(folderCacheKey(folderId, userId));
}

/**
 * Read a user's default git identity, or null when they have none.
 *
 * The default row is the `is_default` flag the service layer maintains, with
 * "oldest first" as the tie-break so a user whose flag was never set (restored
 * or seeded database) still resolves to something stable — and a user with a
 * single identity is their own default by construction.
 *
 * Rows are user-editable free text, so the result still goes through
 * {@link buildGitIdentityEnv}'s validation before reaching git.
 */
export async function resolveGitIdentityForUser(
	userId: string | null | undefined,
): Promise<GitIdentity | null> {
	if (!userId) return null;

	const key = userCacheKey(userId);
	const cached = identityCache.get(key);
	if (cached && cached.expiresAt > Date.now()) return cached.identity;

	const revision = identityCacheRevision;
	let identity: GitIdentity | null = null;
	try {
		identity = await fetchDefaultIdentity(userId);
	} catch {
		// A failed lookup must not fail the git operation. Falling back to the host
		// identity is the documented behaviour for "no identity configured", and it
		// is the right outcome here too: the commit still happens.
		return null;
	}

	if (revision === identityCacheRevision)
		identityCache.set(key, { identity, expiresAt: Date.now() + IDENTITY_CACHE_TTL_MS });
	return identity;
}

/**
 * The identity a user commits under for a given narrator.
 *
 * Most specific first: the user's pick for this narrator, then the pick of the sidebar
 * folder that narrator sits in, then — for a subagent — the same two on each session above
 * it ({@link getGitIdentityNarratorChain}), then the user's default. A missing pick at every
 * level — or no narrator at all, which is how the user-scoped call sites resolve (manual
 * commits, project init, chapter merge/cleanup) — falls back to the default. `null` means
 * "this user configured nothing", which the callers turn into "inherit the host config".
 *
 * Every level is read for the same `userId`: a subagent follows what this user picked on
 * the parent session, never what someone else driving that session picked.
 */
export async function resolveGitIdentityForTurn(
	narratorId: string | null | undefined,
	userId: string,
): Promise<GitIdentity | null> {
	for (const levelId of narratorId ? await getGitIdentityNarratorChain(narratorId) : []) {
		const picked = await cachedNarratorPick(levelId, userId);
		if (picked) return picked;
		const folderId = await cachedNarratorFolder(levelId, userId);
		if (folderId) {
			const folderPick = await cachedFolderPick(folderId, userId);
			if (folderPick) return folderPick;
		}
	}
	return resolveGitIdentityForUser(userId);
}

/**
 * The sessions whose picks apply to this narrator, nearest first, starting with itself.
 *
 * A subagent does its parent's work, so without a pick of its own it commits under the
 * parent's; a nested one goes on up to the main session. Only `type = "subagent"` rows go
 * up: a fork also records a `parentNarratorId`, but it is an independent session.
 *
 * Exposed for the pick UI, so what it says a subagent follows comes from the same chain.
 */
export async function getGitIdentityNarratorChain(narratorId: string): Promise<string[]> {
	const chain = [narratorId];
	let parentId = await cachedLaunchingNarrator(narratorId);
	// A malformed parent loop must end the walk, not hang every Bash call.
	while (parentId && !chain.includes(parentId)) {
		chain.push(parentId);
		parentId = await cachedLaunchingNarrator(parentId);
	}
	return chain;
}

async function cachedLaunchingNarrator(narratorId: string): Promise<string | null> {
	const cached = launchedByCache.get(narratorId);
	if (cached && cached.expiresAt > Date.now()) return cached.parentId;
	const revision = identityCacheRevision;
	let parentId: string | null;
	try {
		parentId = await fetchLaunchingNarratorId(narratorId);
	} catch {
		// Not cached: one failed read must not cut a subagent off its parent for the whole TTL.
		return null;
	}
	if (revision === identityCacheRevision)
		launchedByCache.set(narratorId, { parentId, expiresAt: Date.now() + IDENTITY_CACHE_TTL_MS });
	return parentId;
}

async function cachedNarratorPick(narratorId: string, userId: string): Promise<GitIdentity | null> {
	const key = pickCacheKey(narratorId, userId);
	const cached = identityCache.get(key);
	if (cached && cached.expiresAt > Date.now()) return cached.identity;
	const revision = identityCacheRevision;
	const picked = await fetchPickedIdentity(narratorId, userId).catch(() => null);
	if (revision === identityCacheRevision)
		identityCache.set(key, { identity: picked, expiresAt: Date.now() + IDENTITY_CACHE_TTL_MS });
	return picked;
}

async function cachedFolderPick(folderId: string, userId: string): Promise<GitIdentity | null> {
	const key = folderCacheKey(folderId, userId);
	const cached = identityCache.get(key);
	if (cached && cached.expiresAt > Date.now()) return cached.identity;
	const revision = identityCacheRevision;
	const picked = await fetchFolderPick(folderId, userId).catch(() => null);
	if (revision === identityCacheRevision)
		identityCache.set(key, { identity: picked, expiresAt: Date.now() + IDENTITY_CACHE_TTL_MS });
	return picked;
}

/**
 * Which sidebar folder this narrator currently sits in, for this user.
 *
 * Exposed for the pick UI: a session that has no pick of its own follows its folder,
 * so the selection has to say WHICH folder it follows.
 */
export function getNarratorFolderIdForUser(
	narratorId: string,
	userId: string,
): Promise<string | null> {
	return cachedNarratorFolder(narratorId, userId);
}

/**
 * Which sidebar folder this narrator currently sits in, for this user.
 *
 * Cached separately from identities: moving a session between folders is a layout change,
 * and the TTL bounds how long the old folder's identity can still apply.
 */
async function cachedNarratorFolder(narratorId: string, userId: string): Promise<string | null> {
	const key = folderOfCacheKey(narratorId, userId);
	const cached = folderOfCache.get(key);
	if (cached && cached.expiresAt > Date.now()) return cached.folderId;
	const revision = identityCacheRevision;
	const folderId = await fetchNarratorFolderId(narratorId, userId).catch(() => null);
	if (revision === identityCacheRevision)
		folderOfCache.set(key, { folderId, expiresAt: Date.now() + IDENTITY_CACHE_TTL_MS });
	return folderId;
}

/** The default row (see {@link resolveGitIdentityForUser} for what "default" means). */
async function fetchDefaultIdentity(userId: string): Promise<GitIdentity | null> {
	const { asc, db, readQuery, desc, eq, userGitIdentities } = await loadIdentityQueryDependencies();
	const rows = await readQuery(
		db
			.select({ name: userGitIdentities.name, email: userGitIdentities.email })
			.from(userGitIdentities)
			.where(eq(userGitIdentities.userId, userId))
			.orderBy(
				desc(userGitIdentities.isDefault),
				asc(userGitIdentities.createdAt),
				asc(userGitIdentities.id),
			)
			.limit(1),
		{ executionPolicy: "worker-required", maxRows: 1 },
	);
	return toIdentity(rows[0]);
}

/** The identity one user picked for one narrator, or null when they made no pick. */
async function fetchPickedIdentity(
	narratorId: string,
	userId: string,
): Promise<GitIdentity | null> {
	const { and, db, readQuery, eq, narratorGitIdentityBindings, userGitIdentities } =
		await loadIdentityQueryDependencies();
	const rows = await readQuery(
		db
			.select({ name: userGitIdentities.name, email: userGitIdentities.email })
			.from(narratorGitIdentityBindings)
			.innerJoin(
				userGitIdentities,
				eq(userGitIdentities.id, narratorGitIdentityBindings.identityId),
			)
			.where(
				and(
					eq(narratorGitIdentityBindings.narratorId, narratorId),
					eq(narratorGitIdentityBindings.userId, userId),
				),
			)
			.limit(1),
		{ executionPolicy: "worker-required", maxRows: 1 },
	);
	return toIdentity(rows[0]);
}

/** The identity one user picked for one sidebar folder, or null when they made no pick. */
async function fetchFolderPick(folderId: string, userId: string): Promise<GitIdentity | null> {
	const { and, db, readQuery, eq, folderGitIdentityBindings, userGitIdentities } =
		await loadIdentityQueryDependencies();
	const rows = await readQuery(
		db
			.select({ name: userGitIdentities.name, email: userGitIdentities.email })
			.from(folderGitIdentityBindings)
			.innerJoin(
				userGitIdentities,
				and(
					eq(userGitIdentities.id, folderGitIdentityBindings.identityId),
					eq(userGitIdentities.userId, userId),
				),
			)
			.where(
				and(
					eq(folderGitIdentityBindings.folderId, folderId),
					eq(folderGitIdentityBindings.userId, userId),
				),
			)
			.limit(1),
		{ executionPolicy: "worker-required", maxRows: 1 },
	);
	return toIdentity(rows[0]);
}

/**
 * The sidebar folder this narrator sits in, for this user.
 *
 * A session can sit in more than one folder; the first one in sidebar order wins, so the
 * inherited identity matches the folder the reader sees first.
 */
async function fetchNarratorFolderId(narratorId: string, userId: string): Promise<string | null> {
	const { and, asc, db, readQuery, eq, isNotNull, userRecentTabs } =
		await loadIdentityQueryDependencies();
	const rows = await readQuery(
		db
			.select({ folderId: userRecentTabs.folderId })
			.from(userRecentTabs)
			.where(
				and(
					eq(userRecentTabs.userId, userId),
					eq(userRecentTabs.representedNarratorId, narratorId),
					isNotNull(userRecentTabs.folderId),
				),
			)
			.orderBy(asc(userRecentTabs.sortOrder))
			.limit(1),
		{ executionPolicy: "worker-required", maxRows: 1 },
	);
	return rows[0]?.folderId ?? null;
}

/** The session that launched this subagent, or null for any other session. */
async function fetchLaunchingNarratorId(narratorId: string): Promise<string | null> {
	const { and, db, readQuery, eq, narrators } = await loadIdentityQueryDependencies();
	const rows = await readQuery(
		db
			.select({ parentId: narrators.parentNarratorId })
			.from(narrators)
			.where(and(eq(narrators.id, narratorId), eq(narrators.type, "subagent")))
			.limit(1),
		{ executionPolicy: "worker-required", maxRows: 1 },
	);
	return rows[0]?.parentId ?? null;
}

/** Re-validate a stored row through the shared identifier rules. */
function toIdentity(row: { name: string; email: string } | undefined): GitIdentity | null {
	const name = normalizeGitIdentPart(row?.name);
	const email = normalizeGitIdentPart(row?.email);
	return name && email ? { name, email } : null;
}

/** The env overrides for a single user, or null to inherit the host identity. */
export async function resolveUserGitIdentityEnv(
	userId: string | null | undefined,
): Promise<GitIdentityEnv | null> {
	return buildGitIdentityEnv(await resolveGitIdentityForUser(userId));
}

/**
 * The env overrides for an agent turn.
 *
 * Prefers the triggering user and falls back to the narrator's owner, so a
 * background continuation still attributes its commits to the person whose
 * session it is rather than to the host machine. Whichever of the two applies,
 * their pick for this narrator (or, for a subagent, for the sessions above it)
 * beats their default identity
 * ({@link resolveGitIdentityForTurn}).
 */
export async function resolveNarratorGitIdentityEnv(input: {
	turnUserId?: string | null;
	narratorId?: string | null;
}): Promise<GitIdentityEnv | null> {
	if (input.turnUserId) {
		const identity = await resolveGitIdentityForTurn(input.narratorId, input.turnUserId);
		// A triggering user who configured no identity does NOT hand authorship to
		// the narrator's owner: the owner did not make this change.
		return buildGitIdentityEnv(identity);
	}
	if (!input.narratorId) return null;
	const ownerUserId = await resolveNarratorOwnerUserId(input.narratorId);
	if (!ownerUserId) return null;
	return buildGitIdentityEnv(await resolveGitIdentityForTurn(input.narratorId, ownerUserId));
}

/** The owner of a narrator, used only as the no-triggering-user fallback. */
async function resolveNarratorOwnerUserId(narratorId: string): Promise<string | null> {
	try {
		const { db, readQuery, eq, narrators } = await loadIdentityQueryDependencies();
		const row = await readQuery(
			db.query.narrators.findFirst({
				where: eq(narrators.id, narratorId),
				columns: { ownerUserId: true },
			}),
			{ executionPolicy: "worker-required", maxRows: 1 },
		);
		return row?.ownerUserId ?? null;
	} catch {
		return null;
	}
}
