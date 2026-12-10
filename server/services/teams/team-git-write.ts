/**
 * The git a team's work start (W) runs in the project's repository with the network: the fetch
 * of `origin/<base>` into its remote-tracking ref only (`fetchBaseFromOrigin`, from origin's URL
 * itself; a password in it by environment only), and where origin is (`originTarget`, for the
 * hosting read). Merging, pushing and pull requests are the agents' own git / gh: nothing here
 * writes a branch, a commit or any ref but `refs/remotes/origin/<base>`.
 *
 * The rule for every command here: nothing from the repository's own configuration (local or
 * worktree scope, which agents can write — `.git/config` is shared by every worktree) may run a
 * program or choose credentials, transport or identity. Sensitive keys are read with
 * `--show-scope` (`scopedConfig`); only system and global values are honoured, and a repository
 * value is overridden at command scope with the host's value or a neutral one — or, where no
 * neutral value exists, the command is refused. On top of that every command carries the
 * hardening of `git-exec-hardening.ts` (no hook of any kind, no fsmonitor, external diff, filters,
 * configuration-defined hooks or custom merge drivers), re-read right before each command that
 * can run a program, plus a timeout, an output cap and the job's abort signal.
 */
import { AppError, GitError } from "../../lib/errors";
import {
	cleanGitEnv,
	GIT_NO_EXEC_CONFIG,
	gitConfigEnv,
	TRUE_HISTORY_ENV,
	untrustedProgramOverrides,
} from "../../lib/git-exec-hardening";
import { envWithAmbientProxy } from "../../lib/net/proxy-env";
import { safeSpawn } from "../../lib/spawn";
import { configuredPrograms, prepareTeamRepo } from "./team-git";

/** Ordinary reads. */
const SHORT_TIMEOUT_MS = 30_000;
const SMALL_OUTPUT_BYTES = 64 * 1024;
/** Network fetch from origin. */
const FETCH_TIMEOUT_MS = 120_000;

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

type ConfigEntries = ReadonlyArray<readonly [string, string]>;

interface RunResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	truncated: boolean;
	timedOut: boolean;
}

async function run(
	cwd: string,
	args: readonly string[],
	options: {
		config: ConfigEntries;
		timeout?: number;
		maxOutputBytes?: number;
		env?: Record<string, string | undefined>;
		network?: boolean;
		signal?: AbortSignal;
	},
): Promise<RunResult> {
	options.signal?.throwIfAborted();
	// Before anything that could read an object: no lazy fetch through a promisor remote.
	await prepareTeamRepo(cwd);
	options.signal?.throwIfAborted();
	// Nothing inherited routes git to another repository, object store or configuration.
	const base = cleanGitEnv(options.network ? envWithAmbientProxy() : process.env);
	const result = await safeSpawn({
		cmd: ["git", "--no-optional-locks", "-C", cwd, ...args],
		env: {
			...base,
			GIT_TERMINAL_PROMPT: "0",
			GIT_ASKPASS: undefined,
			SSH_ASKPASS: undefined,
			LC_ALL: "C",
			LANG: "C",
			...(options.env ?? {}),
			...gitConfigEnv(options.config),
			// Replacement refs and grafts are never read (`TRUE_HISTORY_ENV`).
			...TRUE_HISTORY_ENV,
		},
		timeout: options.timeout ?? SHORT_TIMEOUT_MS,
		maxOutputBytes: options.maxOutputBytes ?? SMALL_OUTPUT_BYTES,
		signal: options.signal,
		killProcessTree: true,
	});
	options.signal?.throwIfAborted();
	return {
		stdout: result.stdout,
		stderr: result.stderr,
		exitCode: result.exitCode,
		truncated: result.stdoutTruncated === true || result.stderrTruncated === true,
		timedOut: result.terminationReason === "timeout",
	};
}

/** The first line of git's complaint, for an error message (never the whole output). */
function complaint(result: RunResult): string {
	const line = `${result.stderr}\n${result.stdout}`
		.split("\n")
		.map((text) => text.trim())
		.find(Boolean);
	if (result.timedOut) return "git timed out";
	return (line ?? `exit code ${result.exitCode}`).slice(0, 300);
}

function assertBranch(branch: string): void {
	if (
		!branch ||
		branch.startsWith("-") ||
		branch.startsWith("refs/") ||
		/[\s~^:?*[\\\0]|\.\.|@\{/.test(branch)
	)
		throw new GitError(`Not a branch name: ${branch}`);
}

// ── Configuration by scope ──────────────────────────────────────────────────

/** One configuration value with the scope it came from (`system`, `global`, `local`, …). */
export interface ScopedConfigEntry {
	scope: string;
	/** As `--get-regexp` prints it: section and name lowercased, a subsection as written. */
	key: string;
	value: string;
}

const HOST_SCOPES = new Set(["system", "global"]);

/** A value the repository's own configuration set (anything but system, global or command). */
const isRepositoryScope = (scope: string) => !HOST_SCOPES.has(scope) && scope !== "command";

/**
 * The configured values matching `pattern` with their scopes, in git's order (system, global,
 * local, worktree). Command-scope values (NarraFork's own overrides) are left out. Reading
 * configuration runs nothing.
 */
export async function scopedConfig(
	cwd: string,
	pattern: string,
	signal?: AbortSignal,
): Promise<ScopedConfigEntry[]> {
	const result = await run(cwd, ["config", "-z", "--show-scope", "--get-regexp", pattern], {
		config: GIT_NO_EXEC_CONFIG,
		signal,
	});
	if (result.exitCode === 1 && !result.stdout) return [];
	if (result.exitCode !== 0 || result.truncated)
		throw new GitError(`git config could not read ${pattern}`);
	const entries: ScopedConfigEntry[] = [];
	const records = result.stdout.split("\0");
	for (let index = 0; index + 1 < records.length; index += 2) {
		const scope = records[index] ?? "";
		const record = records[index + 1] ?? "";
		const newline = record.indexOf("\n");
		const key = newline < 0 ? record : record.slice(0, newline);
		// A bare `[section] key` (no `=`) is a boolean true.
		const value = newline < 0 ? "true" : record.slice(newline + 1);
		if (scope !== "command") entries.push({ scope, key, value });
	}
	return entries;
}

/** Every host (system/global) value of a key, in order. */
export function hostValues(entries: readonly ScopedConfigEntry[], key: string): string[] {
	return entries
		.filter((entry) => entry.key === key && HOST_SCOPES.has(entry.scope))
		.map((entry) => entry.value);
}

/** The effective host value of a key (the last system/global one). */
export function hostValue(entries: readonly ScopedConfigEntry[], key: string): string | undefined {
	return hostValues(entries, key).at(-1);
}

/** The keys the repository's own configuration sets, in first-seen order. */
export function repositoryKeys(entries: readonly ScopedConfigEntry[]): string[] {
	return [...new Set(entries.filter((entry) => isRepositoryScope(entry.scope)).map((e) => e.key))];
}

// ── Network ─────────────────────────────────────────────────────────────────

const NETWORK_PATTERN =
	"^(credential\\..*|core\\.askpass|core\\.sshcommand|core\\.gitproxy|http\\..*|remote\\.origin\\.(url|proxy|vcs|uploadpack)|url\\..*\\.insteadof|protocol\\..*)$";

/**
 * A fetch or push the configuration makes unsafe: the key that does (by default one of the
 * repository's own; `message` words any other case). Key and message are redacted of every URL's
 * login (a rule's key can be `url.https://user:token@host/.insteadof`): they reach responses,
 * events and logs.
 */
export class UnsafeRemoteConfigError extends AppError {
	readonly key: string;
	constructor(key: string, message?: string) {
		const safe = redactUserinfo(key);
		super(
			redactUserinfo(
				message ??
					`The repository's own configuration sets ${safe}, which could run a program or choose where origin is or the credentials or transport used with it; NarraFork does not fetch with it or read origin's hosting through it (set it in the global configuration instead)`,
			),
			409,
			"TEAM_REMOTE_CONFIG_UNSAFE",
		);
		this.key = safe;
	}
}

/** The proxy the server's own environment names for a URL (what an unset `http.proxy` means). */
function ambientProxy(env: Record<string, string | undefined>, url: string | undefined): string {
	const https = url?.startsWith("https:") ?? true;
	return (
		(https ? (env.HTTPS_PROXY ?? env.https_proxy) : (env.HTTP_PROXY ?? env.http_proxy)) ??
		env.ALL_PROXY ??
		env.all_proxy ??
		""
	);
}

/**
 * How ssh is chosen for a fetch: an operator's `GIT_SSH_COMMAND` / `GIT_SSH` in the server's
 * environment wins; else the host's (system/global) `core.sshCommand`, passed explicitly; else
 * `ssh -o BatchMode=yes`. A repository's `core.sshCommand` never applies.
 */
export function sshSettings(
	entries: readonly ScopedConfigEntry[],
	env: Record<string, string | undefined>,
): { overrides: Array<readonly [string, string]>; env: Record<string, string> } {
	const host = hostValue(entries, "core.sshcommand");
	if (env.GIT_SSH_COMMAND) return { overrides: [["core.sshCommand", host ?? ""]], env: {} };
	// `GIT_SSH` alone ranks below any core.sshCommand (even the empty override): passed on as
	// the command it names, quoted.
	if (env.GIT_SSH)
		return {
			overrides: [["core.sshCommand", ""]],
			env: { GIT_SSH_COMMAND: shellWord(env.GIT_SSH) },
		};
	if (host) return { overrides: [["core.sshCommand", host]], env: {} };
	return {
		overrides: [["core.sshCommand", ""]],
		env: { GIT_SSH_COMMAND: "ssh -o BatchMode=yes" },
	};
}

/**
 * Command-scope overrides for a fetch from origin that keep the repository's configuration from
 * choosing credentials, programs or transport: credential helpers back to the host's list (reset,
 * then the host's re-added), every other repository `credential.*`, `core.askPass` and `http.*`
 * key to the host's value or a neutral one (`sslVerify` true, a proxy the server's own, extra
 * headers and cookie files none); a repository `http.*` key with neither, a repository
 * `remote.origin.vcs`, or a repository `url.*.insteadOf` that rewrites origin's URL refuses the
 * fetch (`UnsafeRemoteConfigError`). Transports are limited to https, http, ssh, git and local
 * paths; `ext::` never.
 */
export function networkOverrides(
	entries: readonly ScopedConfigEntry[],
	env: Record<string, string | undefined>,
): { overrides: Array<readonly [string, string]>; env: Record<string, string> } {
	const originUrl = entries.filter((entry) => entry.key === "remote.origin.url").at(-1)?.value;
	const overrides: Array<readonly [string, string]> = [];
	for (const key of repositoryKeys(entries)) {
		const lower = key.toLowerCase();
		if (lower === "remote.origin.url" || lower === "core.sshcommand") continue;
		// `--upload-pack` on the command line replaces a repository `remote.origin.uploadpack`.
		if (lower.startsWith("protocol.") || lower === "remote.origin.uploadpack") continue;
		// First match wins and command scope comes last: a repository value cannot be overridden.
		if (lower === "core.gitproxy" || lower === "remote.origin.vcs")
			throw new UnsafeRemoteConfigError(key);
		if (lower.startsWith("url.") && lower.endsWith(".insteadof")) {
			const prefixes = entries
				.filter((entry) => entry.key === key && isRepositoryScope(entry.scope))
				.map((entry) => entry.value);
			// An empty prefix matches every URL (git's `alias_url`).
			if (originUrl && prefixes.some((prefix) => originUrl.startsWith(prefix)))
				throw new UnsafeRemoteConfigError(key);
			continue;
		}
		if (isHelperKey(lower) || isExtraHeaderKey(lower)) continue;
		// Security defaults (true) never become false through an empty override.
		if (lower.endsWith(".protectprotocol") || lower.endsWith(".sanitizeprompt")) {
			overrides.push([key, hostValue(entries, key) ?? "true"]);
			continue;
		}
		const host = hostValue(entries, key);
		if (host !== undefined) {
			overrides.push([key, host]);
			continue;
		}
		if (lower.startsWith("credential.") || lower === "core.askpass") {
			overrides.push([key, ""]);
			continue;
		}
		if (lower === "remote.origin.proxy" || (lower.startsWith("http.") && lower.endsWith(".proxy")))
			overrides.push([key, ambientProxy(env, originUrl)]);
		else if (lower.startsWith("http.") && lower.endsWith(".sslverify"))
			overrides.push([key, "true"]);
		else if (lower.startsWith("http.") && lower.endsWith(".cookiefile")) overrides.push([key, ""]);
		else if (lower.startsWith("http.") && lower.endsWith(".savecookies"))
			overrides.push([key, "false"]);
		else throw new UnsafeRemoteConfigError(key);
	}
	// Credential helpers: one empty value resets the whole list (every `credential.*.helper` key
	// shares it), then the host's helpers are added back in the order git read them.
	const helpers: Array<readonly [string, string]> = [];
	if (repositoryKeys(entries).some((key) => isHelperKey(key.toLowerCase())))
		helpers.push(["credential.helper", ""], ...hostHelpers(entries));
	// Extra headers accumulate the same way: reset, then the host's again, in order.
	if (repositoryKeys(entries).some((key) => isExtraHeaderKey(key.toLowerCase())))
		helpers.push(
			["http.extraHeader", ""],
			...entries
				.filter(
					(entry) => HOST_SCOPES.has(entry.scope) && isExtraHeaderKey(entry.key.toLowerCase()),
				)
				.map((entry) => [entry.key, entry.value] as const),
		);
	const ssh = sshSettings(entries, env);
	return {
		overrides: [
			...helpers,
			...overrides,
			...ssh.overrides,
			["core.gitProxy", ""],
			["remote.origin.uploadpack", "git-upload-pack"],
			["protocol.allow", "never"],
			["protocol.https.allow", "always"],
			["protocol.http.allow", "always"],
			["protocol.ssh.allow", "always"],
			["protocol.git.allow", "always"],
			["protocol.file.allow", "always"],
			["protocol.ext.allow", "never"],
		],
		env: ssh.env,
	};
}

/**
 * Push-only configuration a repository can set: a `url.*.pushInsteadOf` (and the `insteadOf` the
 * fetch rules already read), and `remote.<name>.*` of every remote (a remote whose name is the
 * very URL pushed to applies to an explicit URL too).
 */
const PUSH_PATTERN =
	"^(url\\..*\\.(insteadof|pushinsteadof)|remote\\..*\\.(url|pushurl|receivepack|uploadpack|vcs|proxy|push|mirror))$";

/**
 * Refuse a push (or, `fetch`, a fetch) whose URL the repository's own configuration would rewrite
 * or reconfigure: a repository `url.*.insteadOf` (a push: or `url.*.pushInsteadOf`) whose prefix
 * starts the URL, or a repository `remote.<URL>.*` (a remote named by the URL itself). The host's
 * own rewrites are the operator's and apply.
 */
export function assertPushUrlUntouched(
	entries: readonly ScopedConfigEntry[],
	url: string,
	direction: "push" | "fetch" = "push",
): void {
	for (const entry of entries) {
		if (!isRepositoryScope(entry.scope)) continue;
		const lower = entry.key.toLowerCase();
		if (
			lower.startsWith("url.") &&
			(lower.endsWith(".insteadof") ||
				(direction === "push" && lower.endsWith(".pushinsteadof"))) &&
			// An empty prefix matches every URL (git's `alias_url`).
			url.startsWith(entry.value)
		)
			throw new UnsafeRemoteConfigError(entry.key);
		if (lower.startsWith("remote.")) {
			const name = entry.key.slice("remote.".length, entry.key.lastIndexOf("."));
			if (name === url) throw new UnsafeRemoteConfigError(entry.key);
		}
	}
}

/** Origin's URL and every rewrite that could apply to it. */
const ORIGIN_PATTERN = "^(remote\\.origin\\.(url|pushurl)|url\\..*\\.(insteadof|pushinsteadof))$";

/** Where origin is: its configured URL, and that URL as the host's rewrites leave it. */
export interface OriginTarget {
	url: string;
	resolved: string;
}

/**
 * `url.<base>.*` rules in the order git's `alias_url` weighs them (`remote.c`): one rewrite per
 * base (and per kind, `insteadOf` / `pushInsteadOf`) in the order each base first appears, its
 * values in configuration order. With a strict "longer wins", the first of equally long prefixes in
 * that order is the one git takes.
 */
function inGitOrder(entries: readonly ScopedConfigEntry[]): ScopedConfigEntry[] {
	const groups = new Map<string, ScopedConfigEntry[]>();
	for (const entry of entries) {
		const dot = entry.key.lastIndexOf(".");
		const group = `${entry.key.slice(dot).toLowerCase()}\0${entry.key.slice(0, dot)}`;
		const list = groups.get(group);
		if (list) list.push(entry);
		else groups.set(group, [entry]);
	}
	return [...groups.values()].flat();
}

/**
 * The URL a set of `url.<base>.<key>` entries rewrites `url` to: the longest matching prefix wins
 * (git's rule), and the URL is returned as it is when none matches.
 */
function rewritten(
	url: string,
	entries: readonly ScopedConfigEntry[],
	key: "insteadof" | "pushinsteadof",
): string | null {
	let best: { base: string; prefix: string } | null = null;
	for (const entry of inGitOrder(entries)) {
		const lower = entry.key.toLowerCase();
		if (!lower.startsWith("url.") || !lower.endsWith(`.${key}`)) continue;
		const prefix = entry.value;
		// An explicitly empty prefix matches every URL (the shortest match), as in git.
		if (!url.startsWith(prefix)) continue;
		if (!best || prefix.length > best.prefix.length)
			best = { base: entry.key.slice("url.".length, entry.key.length - key.length - 1), prefix };
	}
	return best ? best.base + url.slice(best.prefix.length) : null;
}

/** See {@link TeamRepoGit.originTarget}. */
export function originTargetOf(entries: readonly ScopedConfigEntry[]): OriginTarget | null {
	const pushurl = entries.find((entry) => entry.key.toLowerCase() === "remote.origin.pushurl");
	// Origin is its one URL, and only that: a push URL of any scope is refused (the hosting read
	// would otherwise name a repository other than the one an agent's push reaches).
	if (pushurl)
		throw new UnsafeRemoteConfigError(
			pushurl.key,
			isRepositoryScope(pushurl.scope)
				? undefined
				: `The host's configuration sets ${pushurl.key}; NarraFork reads origin only from its URL and does not read its hosting while a push URL is set`,
		);
	const urls = entries.filter((entry) => entry.key.toLowerCase() === "remote.origin.url");
	if (urls.length === 0) return null;
	if (urls.length > 1)
		throw new UnsafeRemoteConfigError(
			"remote.origin.url",
			"origin has several URLs; NarraFork reads origin's hosting only from a single one",
		);
	const url = urls[0]?.value.trim() ?? "";
	if (!url) return null;
	// Where git pushes is exactly the argument it is given (`resolveRemoteArgument`): the hosting is
	// read from that very URL.
	const argument = resolveRemoteArgument(url, entries, "push");
	// An argument git cannot be given is never "not GitHub": the hosting is `unsafe`.
	if ("message" in argument)
		throw new UnsafeRemoteConfigError("remote.origin.url", argument.message);
	return { url, resolved: argument.url };
}

/** A URL with any userinfo (`user:token@`) removed, for messages. */
export function redactUserinfo(text: string): string {
	return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s'"]+@/gi, "$1");
}

/** The login a URL's userinfo carries (`user:password@`), decoded as git decodes it. */
export interface UrlCredentials {
	protocol: string;
	/** As git's credential protocol names it: everything between `@` and the first `/`. */
	host: string;
	username: string;
	password: string;
}

/** `%XX` decoded to bytes, the rest kept (git's `url_decode`: a malformed escape stays as is). */
function percentDecode(text: string): string {
	if (!text.includes("%")) return text;
	const bytes = new TextEncoder().encode(text);
	const out: number[] = [];
	const hex = (byte: number | undefined) =>
		byte === undefined ? -1 : Number.parseInt(String.fromCharCode(byte), 16);
	for (let i = 0; i < bytes.length; i++) {
		const high = hex(bytes[i + 1]);
		const low = hex(bytes[i + 2]);
		if (bytes[i] === 0x25 && high >= 0 && low >= 0) {
			out.push(high * 16 + low);
			i += 2;
		} else out.push(bytes[i] as number);
	}
	return new TextDecoder().decode(Uint8Array.from(out));
}

/**
 * A remote URL with its login taken out, so that the password never reaches a command line (git
 * hands the URL to `git-remote-https` as an argument too, and every process's argv is
 * world-readable): `https://user:token@host/o/r` becomes `https://host/o/r` — the whole userinfo,
 * so curl does not first try the user with an empty password (an extra 401 that counts toward a
 * lockout) — and the login is returned for {@link credentialFromEnvironment}, whose helper gives
 * git both. A URL with a user but no password is returned as it is. Parsed as git's
 * `credential_from_url` parses it (the first `@` before the first `/`, the first `:` before it).
 * Null when the URL carries a password that cannot be handed over that way: a transport other than
 * http(s), or a value with a newline or NUL.
 */
export function splitUrlCredentials(
	url: string,
): { url: string; credentials: UrlCredentials | null } | null {
	const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url);
	if (!scheme) return { url, credentials: null };
	const rest = url.slice(scheme[0].length);
	const slash = rest.indexOf("/");
	const end = slash < 0 ? rest.length : slash;
	const at = rest.indexOf("@");
	if (at < 0 || at >= end) return { url, credentials: null };
	const colon = rest.slice(0, at).indexOf(":");
	if (colon < 0) return { url, credentials: null };
	const protocol = scheme[1] as string;
	if (!/^https?$/i.test(protocol)) return null;
	const username = percentDecode(rest.slice(0, colon));
	const password = percentDecode(rest.slice(colon + 1, at));
	if (/[\n\0]/.test(username) || /[\n\0]/.test(password)) return null;
	return {
		url: `${scheme[0]}${rest.slice(at + 1)}`,
		credentials: { protocol, host: rest.slice(at + 1, end), username, password },
	};
}

/** Whether a remote URL is a bare name (no `/`, `\\`, `:` or scheme): a nickname to `git fetch`. */
const isBareName = (value: string) => !/[/\\:]/.test(value);

/** The rule keys of one direction: a fetch reads `insteadOf`, a push `pushInsteadOf` too. */
const rewriteKeys = (direction: "fetch" | "push") =>
	direction === "push" ? [".insteadof", ".pushinsteadof"] : [".insteadof"];

/** The longest rule (`url.<base>.<key>` of `entries`) whose prefix starts `url`, or null. */
function matchingRule(
	url: string,
	entries: readonly ScopedConfigEntry[],
	direction: "fetch" | "push",
): ScopedConfigEntry | null {
	let best: ScopedConfigEntry | null = null;
	for (const entry of inGitOrder(entries)) {
		const lower = entry.key.toLowerCase();
		if (!lower.startsWith("url.") || !rewriteKeys(direction).some((key) => lower.endsWith(key)))
			continue;
		if (
			// An explicitly empty prefix matches every URL (the shortest match), as in git.
			url.startsWith(entry.value) &&
			entry.value.length > (best?.value.length ?? -1)
		)
			best = entry;
	}
	return best;
}

/**
 * The exact argument git is given for a fetch or push of `configured` (a remote's URL), and the
 * login split off it — the one rule for every host rewrite:
 *
 * 1. NarraFork makes git's single rewrite pass itself, as git does for a named remote
 *    (`remote.c:alias_all_urls`): a push takes the host's longest matching `pushInsteadOf`, else
 *    its longest matching `insteadOf`; a fetch only `insteadOf` (an empty prefix matches every
 *    URL; ties go as in git, {@link inGitOrder}). Only system/global rules; one of
 *    the repository's own (local or worktree) that matches is refused.
 * 2. The login is split off (`splitUrlCredentials`) and a bare name becomes `./<name>` (a path, as
 *    for the named remote; to `git fetch` a bare name is a nickname).
 * 3. Git must not rewrite that argument again: when a host rule matches it, the URL with the user
 *    kept (`https://user@host/…`, when the login had a user) is tried instead, and when a rule
 *    matches that too the remote is refused (`UnsafeRemoteConfigError`). So what git contacts is
 *    the argument itself: `http.<argument>.*` settings are keyed on the real destination, and the
 *    hosting read from `originTarget().resolved` is that destination.
 *
 * A password on a transport that cannot take it by environment, or an argument not safe on a
 * command line, is `message` (every caller fails on it; `originTarget` as `unsafe`).
 */
export function resolveRemoteArgument(
	configured: string,
	entries: readonly ScopedConfigEntry[],
	direction: "fetch" | "push",
): { url: string; credentials: UrlCredentials | null } | { message: string } {
	const repository = entries.filter((entry) => isRepositoryScope(entry.scope));
	const host = entries.filter((entry) => HOST_SCOPES.has(entry.scope));
	const own = matchingRule(configured, repository, direction);
	if (own) throw new UnsafeRemoteConfigError(own.key);
	const rewrittenUrl =
		(direction === "push" ? rewritten(configured, host, "pushinsteadof") : null) ??
		rewritten(configured, host, "insteadof") ??
		configured;
	const split = splitUrlCredentials(rewrittenUrl);
	if (!split)
		return {
			message:
				"Origin's URL carries a password NarraFork cannot hand to git without putting it on a command line; use a credential helper of the host instead",
		};
	// The user kept, when there is one (with an empty user, `https://@host/…`, git never asks the
	// helper for the password: no use).
	const userKept =
		split.credentials?.username && split.url !== rewrittenUrl
			? rewrittenUrl.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^:@/]*):[^@/]*@/i, "$1$2@")
			: null;
	const candidates = [split.url, ...(userKept && userKept !== split.url ? [userKept] : [])].map(
		(url) => (isBareName(url) ? `./${url}` : url),
	);
	if (candidates.some((url) => !url || url.startsWith("-") || unsafeForCommand(url)))
		return { message: "Origin's URL resolves to one git cannot be given on a command line" };
	const again: string[] = [];
	for (const url of candidates) {
		const ownAgain = matchingRule(url, repository, direction);
		if (ownAgain) throw new UnsafeRemoteConfigError(ownAgain.key);
		const rule = matchingRule(url, host, direction);
		if (!rule) return { url, credentials: split.credentials };
		again.push(rule.key);
	}
	throw new UnsafeRemoteConfigError(
		again[0] ?? "url.*.insteadof",
		redactUserinfo(
			`origin's URL ${configured} resolves to ${candidates.join(" (or, with its user, ")}${candidates.length > 1 ? ")" : ""}, which the host's ${[...new Set(again)].join(" / ")} would rewrite again; git rewrites a remote's URL once, so NarraFork does not ${direction === "push" ? "push to" : "fetch from"} it (make the host's rule give the final URL)`,
		),
	);
}

/**
 * The credential helper that answers with a URL's login from the environment only: it prints
 * `NARRAFORK_PUSH_USERNAME` / `NARRAFORK_PUSH_PASSWORD` for a `get` of exactly the URL's protocol
 * and host, and nothing otherwise (no `store`, no `erase`). Its command line names the variables,
 * never their values; a process's environment is readable by its owner only.
 */
const ENV_CREDENTIAL_HELPER = [
	"!f() {",
	'test "$1" = get || return 0;',
	"p=; h=;",
	'while IFS= read -r l && test -n "$l"; do',
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's own parameter expansion
	'case "$l" in protocol=*) p="${l#protocol=}" ;; host=*) h="${l#host=}" ;; esac;',
	"done;",
	'test "$p" = "$NARRAFORK_PUSH_PROTOCOL" && test "$h" = "$NARRAFORK_PUSH_HOST" || return 0;',
	'printf \'username=%s\\npassword=%s\\n\' "$NARRAFORK_PUSH_USERNAME" "$NARRAFORK_PUSH_PASSWORD";',
	"}; f",
].join(" ");

/**
 * Command-scope settings and environment that give git a URL's login without any command line
 * carrying it: the helper list reset, {@link ENV_CREDENTIAL_HELPER} first (as the login in the URL
 * came first before), then the host's own helpers again in their order. Goes after every other
 * override (its reset clears any list before it).
 */
export function credentialFromEnvironment(
	credentials: UrlCredentials,
	entries: readonly ScopedConfigEntry[],
): { overrides: Array<readonly [string, string]>; env: Record<string, string> } {
	return {
		overrides: [
			["credential.helper", ""],
			["credential.helper", ENV_CREDENTIAL_HELPER],
			...hostHelpers(entries),
		],
		env: {
			NARRAFORK_PUSH_PROTOCOL: credentials.protocol,
			NARRAFORK_PUSH_HOST: credentials.host,
			NARRAFORK_PUSH_USERNAME: credentials.username,
			NARRAFORK_PUSH_PASSWORD: credentials.password,
		},
	};
}

const isHelperKey = (lower: string) => lower.startsWith("credential.") && lower.endsWith(".helper");
/** The host's (system/global) credential helpers, in the order git read them. */
const hostHelpers = (entries: readonly ScopedConfigEntry[]) =>
	entries
		.filter((entry) => HOST_SCOPES.has(entry.scope) && isHelperKey(entry.key.toLowerCase()))
		.map((entry) => [entry.key, entry.value] as const);
const isExtraHeaderKey = (lower: string) =>
	lower.startsWith("http.") && lower.endsWith(".extraheader");

// ── The repository's git ────────────────────────────────────────────────────

/** The hardened, network git of one repository (the project's main checkout). */
export interface TeamRepoGit {
	/**
	 * G: where origin is, from the raw configuration (`--show-scope`), never from git's own
	 * rewriting: `url` is `remote.origin.url` as configured (what is pushed to), `resolved` the
	 * same with only the host's (system/global) `pushInsteadOf` / `insteadOf` applied, as git
	 * applies them to that push. Refused (`TEAM_REMOTE_CONFIG_UNSAFE`) when a `remote.origin
	 * .pushurl` is configured, origin has several URLs, or the repository's own `insteadOf` /
	 * `pushInsteadOf` rewrites origin's URL. Null without origin.
	 */
	originTarget(): Promise<OriginTarget | null>;
	resolve(ref: string): Promise<string | null>;
	/**
	 * `origin/<base>` into `refs/remotes/origin/<base>` only; the error text when it failed. Fetched
	 * from origin's URL itself (never by the name), a password in it by environment only.
	 */
	fetchBaseFromOrigin(base: string): Promise<{ ok: true } | { ok: false; message: string }>;
}

export function teamRepoGit(repo: string, options: { signal?: AbortSignal } = {}): TeamRepoGit {
	const { signal } = options;
	/**
	 * The hardening plus the repository's filters, hooks and merge drivers by name, read again
	 * right before every command that could run one (the configuration can change in between).
	 */
	const programConfig = async (): Promise<ConfigEntries> => [
		...GIT_NO_EXEC_CONFIG,
		...untrustedProgramOverrides(await configuredPrograms(repo)),
	];
	/** Reads that run no program (rev-parse). */
	const read = (args: readonly string[], extra: Omit<Parameters<typeof run>[2], "config"> = {}) =>
		run(repo, args, { config: GIT_NO_EXEC_CONFIG, signal, ...extra });

	const resolve = async (ref: string): Promise<string | null> => {
		if (!ref || ref.startsWith("-")) throw new GitError("Expected a ref");
		const result = await read([
			"rev-parse",
			"--verify",
			"--quiet",
			"--end-of-options",
			`${ref}^{commit}`,
		]);
		if (result.exitCode === 1) return null;
		const sha = result.stdout.trim();
		if (result.exitCode !== 0 || !SHA.test(sha))
			throw new GitError(`git rev-parse could not read ${ref}: ${complaint(result)}`);
		return sha;
	};

	return {
		async originTarget() {
			return originTargetOf(await scopedConfig(repo, ORIGIN_PATTERN, signal));
		},
		resolve,
		async fetchBaseFromOrigin(base) {
			assertBranch(base);
			const entries = await scopedConfig(repo, NETWORK_PATTERN, signal);
			const env = envWithAmbientProxy();
			let network: ReturnType<typeof networkOverrides>;
			let source: FetchSource;
			try {
				network = networkOverrides(entries, env);
				// Fetched from origin's URL itself, never by the name: a password in it goes by
				// environment only (as for the push), never on git's or `git-remote-https`'s argv.
				const origin = await fetchSource(repo, signal);
				if ("message" in origin) return { ok: false, message: origin.message };
				source = origin;
			} catch (error) {
				if (error instanceof UnsafeRemoteConfigError) return { ok: false, message: error.message };
				throw error;
			}
			const login = source.credentials
				? credentialFromEnvironment(source.credentials, entries)
				: { overrides: [], env: {} };
			// The host's credentials drive a fetch, so the hardening's emptied credential helper,
			// askpass and ssh command are replaced by `networkOverrides`' host-only values.
			const hardened = (await programConfig()).filter(
				([key]) =>
					key !== "credential.helper" && key !== "core.sshCommand" && key !== "core.askPass",
			);
			const result = await run(
				repo,
				[
					"fetch",
					"--no-write-fetch-head",
					"--no-tags",
					"--no-recurse-submodules",
					"--no-auto-maintenance",
					// Only the refspec given moves a ref: no configured `remote.origin.fetch` mapping
					// (which could force-update a local branch) and no pruning.
					"--refmap=",
					"--no-prune",
					"--no-prune-tags",
					// First value wins for upload-pack: only the command line beats the repository's.
					"--upload-pack=git-upload-pack",
					"--quiet",
					source.url,
					`+refs/heads/${base}:refs/remotes/origin/${base}`,
				],
				{
					config: [
						...hardened,
						...network.overrides,
						["fetch.prune", "false"],
						["fetch.pruneTags", "false"],
						["remote.origin.prune", "false"],
						["remote.origin.pruneTags", "false"],
						// The host's own `remote.origin.proxy` (what `git fetch origin` applied), by
						// environment like every override (a proxy URL may carry a login).
						...source.transport,
						...login.overrides,
					],
					network: true,
					timeout: FETCH_TIMEOUT_MS,
					env: { ...network.env, ...login.env },
					signal,
				},
			);
			return result.exitCode === 0
				? { ok: true }
				: { ok: false, message: redactUserinfo(complaint(result)) };
		},
	};
}

/** Origin's URL, its rewrites, and the transport settings of origin a named fetch applies. */
const FETCH_ORIGIN_PATTERN =
	"^(remote\\.origin\\.(url|proxy|proxyauthmethod)|url\\..*\\.insteadof)$";

/** What a fetch from origin's URL is given (see {@link fetchSource}). */
interface FetchSource {
	url: string;
	credentials: UrlCredentials | null;
	/** Command-scope settings standing in for the host's `remote.origin.*` transport keys. */
	transport: Array<readonly [string, string]>;
}

/**
 * The URL a fetch from origin is given: `remote.origin.url` as configured (the first of several,
 * as `git fetch origin` takes it), resolved once by {@link resolveRemoteArgument} (the host's
 * `insteadOf` applied by NarraFork, the login split off, a bare name as `./<name>` — to
 * `git fetch` a bare name is a remote's nickname — and refused when git would rewrite the result
 * again). The fetch runs in the project's repository, so a repository `url.*.insteadOf` that
 * matches or a `remote.<URL>.*` refuses it (`UnsafeRemoteConfigError`); a password on a transport
 * that cannot take it by environment, or a URL not safe on a command line, is a failure
 * (`message`).
 *
 * A fetch by URL reads no `remote.origin.*`, so the host's (system/global; never the repository's)
 * `remote.origin.proxy` and `remote.origin.proxyAuthMethod` are carried over as `http.proxy` /
 * `http.proxyAuthMethod`, also for the argument itself — which git does not rewrite, so it is the
 * real destination and the most specific `http.<url>.*` match (outranking a host
 * `http.<prefix>.proxy`, as the remote's own setting does). Its other keys are not: `fetch`, `tagOpt`, `prune*` and
 * `uploadpack` are overridden on purpose, `vcs` is refused, and `serverOption` /
 * `followRemoteHEAD` do not apply to this fetch.
 */
async function fetchSource(
	repo: string,
	signal?: AbortSignal,
): Promise<FetchSource | { message: string }> {
	const entries = await scopedConfig(repo, FETCH_ORIGIN_PATTERN, signal);
	const urls = entries.filter((entry) => entry.key.toLowerCase() === "remote.origin.url");
	// Several URLs: `git fetch origin` fetches from the first (in configuration order), so does this.
	const configured = urls[0]?.value.trim() ?? "";
	if (!configured) return { message: "origin has no URL to fetch from" };
	// The host's rewrites made here, once, the login split off, a bare name as a path; git does
	// not rewrite the argument again (`resolveRemoteArgument`).
	const split = resolveRemoteArgument(configured, entries, "fetch");
	if ("message" in split) return split;
	const url = split.url;
	if (url.startsWith("-") || unsafeForCommand(url))
		return { message: "origin's URL cannot be fetched from" };
	// What git is given is what the repository's own configuration may not rewrite or name.
	assertPushUrlUntouched(await scopedConfig(repo, PUSH_PATTERN, signal), url, "fetch");
	return { url, credentials: split.credentials, transport: hostOriginTransport(entries, url) };
}

/**
 * The host's (system/global; never the repository's) `remote.origin.proxy` and
 * `remote.origin.proxyAuthMethod` as command-scope settings for a fetch or push by URL, which
 * reads no `remote.origin.*`: `http.proxy` / `http.proxyAuthMethod`, and for an http(s) URL the
 * same for that URL itself (outranking a host `http.<url>.proxy`, as the remote's setting does).
 * Passed by environment like every override (a proxy URL may carry a login).
 */
function hostOriginTransport(
	entries: readonly ScopedConfigEntry[],
	url: string,
): Array<readonly [string, string]> {
	const transport: Array<readonly [string, string]> = [];
	const http = /^https?:\/\//i.test(url);
	for (const [from, to] of [
		["remote.origin.proxy", "proxy"],
		["remote.origin.proxyauthmethod", "proxyAuthMethod"],
	] as const) {
		const value = hostValue(entries, from);
		if (value === undefined) continue;
		transport.push([`http.${to}`, value]);
		if (http) transport.push([`http.${url}.${to}`, value]);
	}
	return transport;
}

// ── Command-line words ──────────────────────────────────────────────────────

/**
 * A value as one POSIX shell word: bare when it has only safe characters, otherwise
 * single-quoted, a quote closing, escaping and reopening (`'\\''`). Inside single quotes sh
 * expands nothing, so only the quote itself needs care.
 */
const shellWord = (value: string) =>
	/^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * Characters no argument may carry: C0/C1 controls (newline, carriage return, NUL…), DEL and the
 * Unicode line/paragraph separators.
 */
const unsafeCommandCharacter = (code: number) =>
	code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;

/** Whether a value cannot be given to git on a command line (see {@link unsafeCommandCharacter}). */
const unsafeForCommand = (value: string) => {
	for (let i = 0; i < value.length; i++)
		if (unsafeCommandCharacter(value.charCodeAt(i))) return true;
	return false;
};
