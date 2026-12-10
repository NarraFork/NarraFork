/**
 * Where a project's origin lives (W), read off the request path and cached per repository: it
 * decides a team's default work start (`origin/<base>` when origin is on GitHub, else the local
 * base; `team-work-start.ts`).
 *
 * Origin is read from the raw configuration (`team-git-write.ts:originTarget`): `remote.origin
 * .url` with only the host's own `pushInsteadOf` / `insteadOf` applied — never git's
 * `get-url --push`, which would apply a `pushurl` or a rewrite the repository's own configuration
 * (agent-writable) sets; those are refused (`unsafe`). It is parsed here: scp-style `[user@]host:path`,
 * `ssh://[user@]host[:port]/path` (`ssh.github.com:443` is github.com) and
 * `http(s)://[userinfo@]host/path` (userinfo dropped, never logged). The host is lowercased and
 * the path must be exactly `owner/repo` (a trailing `/` and `.git` removed). GitHub is github.com
 * by name; nothing runs gh (merging and pull requests are the agents', with their own git / gh).
 *
 * Requests only read the cache ({@link peekHosting}); a miss or a stale entry starts one
 * background read per repository (single-flight) and answers null ("checking") meanwhile. A read
 * is kept 5 minutes; a failed or refused one 60 seconds.
 */
import type { TeamWorkStart } from "@shared/project-teams";
import { hotSafe } from "../../lib/hot-safe";
import { logger } from "../../lib/logger";
import { type OriginTarget, teamRepoGit, UnsafeRemoteConfigError } from "./team-git-write";

/** A parsed remote URL: lowercased host and its `owner/repo` path. */
export interface RemoteLocation {
	host: string;
	owner: string;
	repo: string;
}

export type ProjectHosting =
	| { kind: "github"; host: string; owner: string; repo: string }
	| { kind: "other"; host: string | null }
	| { kind: "none" }
	/** The push URL could not be read (the work start is then local). */
	| { kind: "unknown" }
	/** G: the repository's own configuration redirects origin (a push URL or a rewrite): refused. */
	| {
			kind: "unsafe";
			key: string;
			/** Why, as a refusal says it (every URL's login redacted). */
			message: string;
	  };

const GITHUB_HOSTS = new Map([
	["github.com", "github.com"],
	["www.github.com", "github.com"],
	["ssh.github.com", "github.com"],
]);

/** Split `owner/repo[.git][/]` into its two segments, or null for any other path. */
function ownerRepo(path: string): { owner: string; repo: string } | null {
	const trimmed = path
		.replace(/^\/+/, "")
		.replace(/\/+$/, "")
		.replace(/\.git$/i, "");
	const parts = trimmed.split("/");
	if (parts.length !== 2) return null;
	const [owner, repo] = parts;
	if (!owner || !repo || owner === "." || owner === ".." || repo === "." || repo === "..")
		return null;
	return { owner, repo };
}

/** Parse a remote URL as git accepts it; null for a local path or anything unrecognized. */
export function parseRemoteUrl(url: string): RemoteLocation | null {
	const value = url.trim();
	if (!value) return null;
	const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(value);
	if (scheme) {
		const protocol = scheme[1]?.toLowerCase();
		if (protocol !== "ssh" && protocol !== "https" && protocol !== "http" && protocol !== "git")
			return null;
		let parsed: URL;
		try {
			parsed = new URL(value);
		} catch {
			return null;
		}
		const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
		if (!host) return null;
		const path = ownerRepo(decodeURIComponent(parsed.pathname));
		return path ? { host, ...path } : null;
	}
	// scp-like: [user@]host:path — no slash before the colon (that would be a local path).
	const scp = /^(?:[^@/]+@)?([^:/\\]+):(?!\/\/)(.+)$/.exec(value);
	if (!scp?.[1] || !scp[2]) return null;
	// `C:\repo` / `C:/repo` is a Windows path, not a host.
	if (/^[a-z]$/i.test(scp[1])) return null;
	const path = ownerRepo(scp[2]);
	return path ? { host: scp[1].toLowerCase(), ...path } : null;
}

/** github.com (and its ssh-over-443 host) by name; null for any other host. */
function githubHostOf(host: string): string | null {
	return GITHUB_HOSTS.get(host.toLowerCase()) ?? null;
}

/** What a push URL says about the hosting (no URL: no origin). */
export function hostingOfUrl(url: string | null): ProjectHosting {
	if (!url) return { kind: "none" };
	const location = parseRemoteUrl(url);
	if (!location) return { kind: "other", host: null };
	const github = githubHostOf(location.host);
	return github
		? { kind: "github", host: github, owner: location.owner, repo: location.repo }
		: { kind: "other", host: location.host };
}

/**
 * The default work start: `origin/<base>` when origin is on GitHub, else the local base (an
 * unreadable origin starts locally, and the item's start is recorded).
 */
export function defaultWorkStart(hosting: ProjectHosting): TeamWorkStart {
	return hosting.kind === "github" ? "remote" : "local";
}

// ── The cache ───────────────────────────────────────────────────────────────

const SUCCESS_TTL_MS = 5 * 60_000;
const FAILURE_TTL_MS = 60_000;
const CACHE_MAX = 200;

interface Entry {
	value: ProjectHosting | null;
	at: number;
	ttl: number;
	pending: Promise<ProjectHosting> | null;
}

/** How origin is read: its URL as configured, and as the host's rewrites leave it. */
type OriginSource = (repo: string) => Promise<OriginTarget | null>;
/** The tests' stand-in: one URL, both configured and resolved. */
type HostingSource = (repo: string) => Promise<string | null>;

const state = hotSafe("narrafork.teams.hosting", () => ({
	entries: new Map<string, Entry>(),
	source: null as OriginSource | null,
	now: () => Date.now(),
}));

const readOrigin: OriginSource = (repo) => teamRepoGit(repo).originTarget();

/** Replace how the push URL is read, and the clock (tests); null restores git. Clears the cache. */
export function setHostingSourceForTests(
	source: HostingSource | null,
	now: (() => number) | null = null,
): void {
	state.source = source
		? async (repo) => {
				const url = await source(repo);
				return url ? { url, resolved: url } : null;
			}
		: null;
	state.now = now ?? (() => Date.now());
	state.entries.clear();
}

/**
 * A repository's origin now: its URL and where it resolves. Throws `UnsafeRemoteConfigError` for
 * a redirected origin.
 */
function readOriginTarget(repo: string): Promise<OriginTarget | null> {
	return (state.source ?? readOrigin)(repo);
}

/** Whether a read hosting is one to keep briefly: a refused origin. */
const shortLived = (value: ProjectHosting) => value.kind === "unsafe";

function refresh(repo: string): Promise<ProjectHosting> {
	const entry = state.entries.get(repo);
	if (entry?.pending) return entry.pending;
	const read = readOriginTarget(repo).then(
		(origin) => hostingOfUrl(origin?.resolved ?? null),
		(error: unknown): ProjectHosting => {
			if (error instanceof UnsafeRemoteConfigError)
				return { kind: "unsafe", key: error.key, message: error.message };
			throw error;
		},
	);
	const pending = read
		.then((value) => {
			const ttl = shortLived(value) ? FAILURE_TTL_MS : SUCCESS_TTL_MS;
			store(repo, { value, at: state.now(), ttl, pending: null });
			return value;
		})
		.catch((error: unknown) => {
			logger.debug("Team hosting could not be read", {
				error: error instanceof Error ? error.message : String(error),
			});
			// Unreadable is unknown, never "not GitHub"; the read is tried again soon.
			const value: ProjectHosting = { kind: "unknown" };
			store(repo, { value, at: state.now(), ttl: FAILURE_TTL_MS, pending: null });
			return value;
		});
	store(repo, {
		value: entry?.value ?? null,
		at: entry?.at ?? 0,
		ttl: entry?.ttl ?? 0,
		pending,
	});
	return pending;
}

function store(repo: string, entry: Entry): void {
	state.entries.delete(repo);
	state.entries.set(repo, entry);
	while (state.entries.size > CACHE_MAX) {
		const oldest = state.entries.keys().next().value;
		if (oldest === undefined) break;
		state.entries.delete(oldest);
	}
}

/**
 * The cached hosting of a repository, or null while it is being read. A stale entry is still
 * answered while it is read again in the background.
 */
export function peekHosting(repo: string): ProjectHosting | null {
	const entry = state.entries.get(repo);
	const fresh = entry?.value && state.now() - entry.at < entry.ttl;
	if (!fresh) void refresh(repo);
	return entry?.value ?? null;
}

/** The hosting of a repository, read now when not cached (background jobs only). */
export async function hostingOf(repo: string): Promise<ProjectHosting> {
	const entry = state.entries.get(repo);
	if (entry?.value && state.now() - entry.at < entry.ttl) return entry.value;
	return refresh(repo);
}
